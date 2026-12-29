// SPDX-License-Identifier: AGPL-3.0-only
import type { ToolViewProps } from "@/ext/host";
import { codexFiles } from "@/components/ToolCard/askParts";
import { FileChanges } from "@/components/ToolCard/FileChanges";

export function CodexPatchView(props: ToolViewProps) {
  const { files } = codexFiles(props.block.tool.input);
  if (files.length === 0) return null;
  return <FileChanges files={files} metadata={props.metadata} />;
}
