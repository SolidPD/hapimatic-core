// SPDX-License-Identifier: AGPL-3.0-only
// The cloud VM backup toolkit is not part of the public core: there are no files here, so
// installToolkit.ts installs nothing. This file gives it its types.

export interface BackupToolkitFile {
  /** The file's name in the repository's toolkit folder. */
  source: string;
  /** Where it goes on the VM, relative to the home folder. */
  target: string;
  mode: number;
  sha256: string;
  content: string;
}

export interface BackupToolkitBundle {
  version: number;
  files: readonly BackupToolkitFile[];
}

export const BACKUP_TOOLKIT_BUNDLE: BackupToolkitBundle = {
  version: 0,
  files: [],
};
