// SPDX-License-Identifier: AGPL-3.0-only
import type { ApiClient } from "@/api/client";
import { useFederationLocalNode } from "@/hooks/queries/useFederatedSessions";

/**
 * Issue #7553: says which machine an update changes, and that the others stay
 * as they are. The page and the update window both render this one text, so
 * they cannot drift apart.
 *
 * A stopgap until one place updates one machine or all of them (#6553). To take
 * it out: delete this file and its test, and its one use in
 * `routes/settings/harness-updates.tsx` and in `HarnessUpdateActions.tsx`.
 *
 * - The name is the label Settings, About shows as "Node", never the id.
 * - The second sentence needs an answered read that lists another machine.
 * - While the read is open or has failed, `localNode` is null: the text then
 *   says "this machine" and claims nothing about others.
 *
 * It renders inline elements only, because the window's text is a paragraph.
 */
export function ThisMachineOnly({
  api,
  className,
}: {
  api: ApiClient | null;
  className?: string;
}) {
  const { localNode, nodes } = useFederationLocalNode(api);
  const hasOthers = localNode !== null && nodes.length > 0;

  return (
    <span data-testid="this-machine-only" className={className}>
      This updates{" "}
      <strong className="break-words font-semibold">
        {localNode?.nodeLabel || "this machine"}
      </strong>{" "}
      only.{hasOthers && " Your other machines stay as they are."}
    </span>
  );
}
