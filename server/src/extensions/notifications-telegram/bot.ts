// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Telegram Bot for HAPI
 *
 * Simplified bot that only handles notifications (permission requests and ready events).
 * All interactive features are handled by the Telegram Mini App.
 */

import { Bot, Context, GrammyError, InlineKeyboard } from "grammy";
import { SyncEngine, Session } from "../../sync/syncEngine";
import { handleCallback, CallbackContext } from "./callbacks";
import {
  formatSessionNotification,
  createNotificationKeyboard,
} from "./sessionView";
import { getAgentName } from "../../notifications/sessionInfo";
import type { NotificationChannel } from "@hapi/protocol/ext";
import type { Store } from "../../store";
import type { ErrorLogger } from "../../logging/errorLogger";

export interface BotContext extends Context {
  // Extended context for future use
}

export interface HappyBotConfig {
  syncEngine: SyncEngine;
  botToken: string;
  miniAppUrl: string;
  store: Store;
  errorLogger?: ErrorLogger | null;
}

/**
 * The pauses before a refused bot is started again (#7997): the first one,
 * doubled each time up to the longest, so that Telegram is never asked often.
 */
const FIRST_PAUSE_MS = 60_000;
const LONGEST_PAUSE_MS = 15 * 60_000;

/**
 * HAPI Telegram Bot - Notification-only mode
 */
export class HappyBot implements NotificationChannel {
  private bot: Bot<BotContext>;
  private syncEngine: SyncEngine | null = null;
  private isRunning = false;
  private readonly miniAppUrl: string;
  private readonly store: Store;
  private readonly errorLogger: ErrorLogger | null;
  private readonly botToken: string;
  private nextPauseMs = FIRST_PAUSE_MS;
  private pauseTimer: ReturnType<typeof setTimeout> | null = null;
  /** Telegram does not take the token (401, 404), and the log has said so. */
  private tokenRefused = false;

  constructor(config: HappyBotConfig) {
    this.syncEngine = config.syncEngine;
    this.miniAppUrl = config.miniAppUrl;
    this.store = config.store;
    this.errorLogger = config.errorLogger ?? null;
    this.botToken = config.botToken;

    this.bot = new Bot<BotContext>(config.botToken);
    this.setupMiddleware();
    this.setupCommands();
    this.setupCallbacks();

    if (this.syncEngine) {
      this.setSyncEngine(this.syncEngine);
    }
  }

  /**
   * Update the sync engine reference (after auth)
   */
  setSyncEngine(engine: SyncEngine): void {
    this.syncEngine = engine;
  }

  /**
   * Get the underlying bot instance
   */
  getBot(): Bot<BotContext> {
    return this.bot;
  }

  /**
   * Start the bot
   */
  async start(): Promise<void> {
    if (this.isRunning) return;

    if (!this.tokenRefused) console.log("[HAPIBot] Starting Telegram bot...");
    this.isRunning = true;
    const startedAt = Date.now();

    // Start polling. Nobody waits for it, and it fails when Telegram refuses
    // the bot: without the catch that ended the hub, at every start (#7997).
    this.bot
      .start({
        onStart: botInfo => {
          this.tokenRefused = false;
          console.log(`[HAPIBot] Bot @${botInfo.username} started`);
        },
      })
      .catch(error => this.handleRefusal(error, Date.now() - startedAt));
  }

  /**
   * The bot does not run any more. One line says why and what follows. A wrong
   * or withdrawn token (401, 404) mostly stays wrong until somebody changes it,
   * so Telegram is asked again seldom and only the first refusal is a line;
   * anything else, a second program on the same token above all (409), can pass
   * by itself sooner.
   */
  private handleRefusal(error: unknown, ranForMs: number): void {
    if (!this.isRunning) return; // The hub has stopped it.
    this.isRunning = false;

    const code = error instanceof GrammyError ? error.error_code : null;
    if (code === 401 || code === 404) {
      if (!this.tokenRefused)
        this.logRefusal(
          error,
          "No message goes out and no button works. Telegram is asked again every 15 min; a changed token needs a new start of the hub."
        );
      this.tokenRefused = true;
      this.startAfter(LONGEST_PAUSE_MS);
      return;
    }
    this.tokenRefused = false;

    // Only a long run makes the pause short again, never a start that went
    // well: Telegram says a 409 at the first poll, after `onStart`.
    if (ranForMs >= LONGEST_PAUSE_MS) this.nextPauseMs = FIRST_PAUSE_MS;
    const pauseMs = this.nextPauseMs;
    this.nextPauseMs = Math.min(2 * pauseMs, LONGEST_PAUSE_MS);
    this.startAfter(pauseMs);
    this.logRefusal(
      error,
      `Its buttons do nothing until then. Next try in ${pauseMs / 60_000} min.`
    );
  }

  private startAfter(pauseMs: number): void {
    this.pauseTimer = setTimeout(() => {
      this.pauseTimer = null;
      void this.start();
    }, pauseMs);
  }

  /**
   * Never the error itself: it can carry the address of the request, and the
   * bot's token is a part of that address.
   */
  private logRefusal(error: unknown, whatFollows: string): void {
    const answer =
      error instanceof GrammyError
        ? `${error.error_code}: ${error.description}`
        : error instanceof Error
          ? error.message
          : String(error);
    const msg =
      `Telegram bot is not running (${answer.replaceAll(this.botToken, "<token>")}). ` +
      whatFollows;
    if (this.errorLogger) {
      // A category of its own: the logger drops lines of a category that has
      // many, and messages that could not be sent are many when a bot is refused.
      this.errorLogger.warn(`[HAPIBot] ${msg}`, {
        category: "telegram-bot-refused",
      });
    } else {
      console.error(`[HAPIBot] ${msg}`);
    }
  }

  /**
   * Stop the bot
   */
  async stop(): Promise<void> {
    if (this.pauseTimer) clearTimeout(this.pauseTimer);
    this.pauseTimer = null;
    if (!this.isRunning) return;

    console.log("[HAPIBot] Stopping Telegram bot...");

    // Before the wait, so that a start that ends by it is no refusal.
    this.isRunning = false;
    await this.bot.stop();
  }

  /**
   * Setup middleware
   */
  private setupMiddleware(): void {
    // Error handling middleware
    this.bot.catch(err => {
      console.error("[HAPIBot] Error:", err.message);
    });
  }

  /**
   * Setup command handlers
   */
  private setupCommands(): void {
    // /app - Open Telegram Mini App (primary entry point)
    this.bot.command("app", async ctx => {
      const keyboard = new InlineKeyboard().webApp("Open App", this.miniAppUrl);
      await ctx.reply("Open HAPI Mini App:", { reply_markup: keyboard });
    });

    // /start - Simple welcome with Mini App link
    this.bot.command("start", async ctx => {
      const keyboard = new InlineKeyboard().webApp("Open App", this.miniAppUrl);
      await ctx.reply(
        "Welcome to HAPI Bot!\n\n" +
          "Use the Mini App for full session management.",
        { reply_markup: keyboard }
      );
    });
  }

  /**
   * Setup callback query handlers for notification buttons
   */
  private setupCallbacks(): void {
    this.bot.on("callback_query:data", async ctx => {
      if (!this.syncEngine) {
        await ctx.answerCallbackQuery("Not connected");
        return;
      }

      const namespace = this.getNamespaceForChatId(ctx.from?.id ?? null);
      if (!namespace) {
        await ctx.answerCallbackQuery("Telegram account is not bound");
        return;
      }

      const data = ctx.callbackQuery.data;

      const callbackContext: CallbackContext = {
        syncEngine: this.syncEngine,
        namespace,
        errorLogger: this.errorLogger,
        answerCallback: async (text?: string) => {
          await ctx.answerCallbackQuery(text);
        },
        editMessage: async (text, keyboard) => {
          await ctx.editMessageText(text, {
            reply_markup: keyboard,
          });
        },
      };

      await handleCallback(data, callbackContext);
    });
  }

  /**
   * Get bound Telegram chat IDs from storage.
   */
  private getBoundChatIds(namespace: string): number[] {
    const users = this.store.users.getUsersByPlatformAndNamespace(
      "telegram",
      namespace
    );
    const ids = new Set<number>();
    for (const user of users) {
      const chatId = Number(user.platformUserId);
      if (Number.isFinite(chatId)) {
        ids.add(chatId);
      }
    }
    return Array.from(ids);
  }

  private getNamespaceForChatId(
    chatId: number | null | undefined
  ): string | null {
    if (!chatId) {
      return null;
    }
    const stored = this.store.users.getUser("telegram", String(chatId));
    return stored?.namespace ?? null;
  }

  /**
   * Send a notification when agent is ready for input.
   */
  async sendReady(session: Session): Promise<void> {
    if (!session.active) {
      return;
    }

    const agentName = getAgentName(session);
    const url = buildMiniAppDeepLink(this.miniAppUrl, `session_${session.id}`);
    const keyboard = new InlineKeyboard().webApp("Open Session", url);

    const chatIds = this.getBoundChatIds(session.namespace);
    if (chatIds.length === 0) {
      return;
    }

    for (const chatId of chatIds) {
      try {
        await this.bot.api.sendMessage(
          chatId,
          `It's ready!\n\n${agentName} is waiting for your command`,
          { reply_markup: keyboard }
        );
      } catch (error) {
        this.logTelegramError("ready", session, chatId, error);
      }
    }
  }

  /**
   * Send permission notification to all bound chats
   */
  async sendPermissionRequest(session: Session): Promise<void> {
    if (!session.active) {
      return;
    }

    const text = formatSessionNotification(session);
    const keyboard = createNotificationKeyboard(session, this.miniAppUrl);

    const chatIds = this.getBoundChatIds(session.namespace);
    if (chatIds.length === 0) {
      return;
    }

    for (const chatId of chatIds) {
      try {
        await this.bot.api.sendMessage(chatId, text, {
          reply_markup: keyboard,
        });
      } catch (error) {
        this.logTelegramError("permission", session, chatId, error);
      }
    }
  }

  private logTelegramError(
    kind: "ready" | "permission",
    session: Session,
    chatId: number,
    error: unknown
  ): void {
    const msg = `Failed to send ${kind} notification to chat ${chatId}`;
    if (this.errorLogger) {
      this.errorLogger.warn(`[HAPIBot] ${msg}`, {
        category: "telegram-bot",
        stack: error instanceof Error ? error.stack : null,
        context: { sessionId: session.id, chatId, kind },
      });
    } else {
      console.error(`[HAPIBot] ${msg}:`, error);
    }
  }
}

function buildMiniAppDeepLink(baseUrl: string, startParam: string): string {
  try {
    const url = new URL(baseUrl);
    url.searchParams.set("startapp", startParam);
    return url.toString();
  } catch {
    const separator = baseUrl.includes("?") ? "&" : "?";
    return `${baseUrl}${separator}startapp=${encodeURIComponent(startParam)}`;
  }
}
