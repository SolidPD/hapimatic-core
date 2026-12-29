// SPDX-License-Identifier: AGPL-3.0-only
/**
 * CardRemoveButton — the trash icon of an expanded card on the Accounts page
 * (issue #4466 R8, #7763), at the right end of the node row or of a key card's
 * actions: the deep-red token, a 44px touch area around a 16px icon, which a
 * long text beside it never narrows (#8127). `label` is
 * its name and its tooltip. The account, OpenAI and key cards share it so the
 * look is one class list. The click stops at the button, so a card-level handler
 * never also sees it; the caller owns the confirm and the layout around it.
 */
import { Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { HoverTooltip } from "@/components/ui/tooltip";
import { usePlatform } from "@/hooks/usePlatform";

export function CardRemoveButton(props: {
  label: string;
  testId: string;
  onRemove: () => void;
  /** Where the card puts it. */
  className: string;
}) {
  const { isTouch } = usePlatform();
  const button = (
    <Button
      type="button"
      variant="ghostStatic"
      size="bare"
      aria-label={props.label}
      data-testid={props.testId}
      onClick={e => {
        e.stopPropagation();
        props.onRemove();
      }}
      className={`size-11 shrink-0 text-[var(--destructive)] hover:opacity-80 ${props.className}`}
    >
      <Trash2 className="h-4 w-4" aria-hidden />
    </Button>
  );
  // On touch the tooltip would take the first tap, so the icon acts at once.
  return isTouch ? (
    button
  ) : (
    <HoverTooltip content={props.label}>{button}</HoverTooltip>
  );
}
