import { revealFileLabel } from "../platform.js";
import type { DropdownMenuItem } from "./DropdownMenu.js";
import {
  CopyIcon,
  ExternalLinkIcon,
  FileDiffIcon,
  FinderIcon,
  QuoteChatIcon,
  ResolveCheckIcon,
  StageIcon,
  TrashIcon,
  UndoIcon,
  UnstageIcon,
  WorkspaceFolderMenuIcon,
} from "./MenuIcons.js";
import { t } from "../../../shared/i18n/index.js";

export type ReviewFileMenuGroup = "staged" | "changes" | "untracked" | "conflicts";

export interface BuildReviewFileMenuOptions {
  group?: ReviewFileMenuGroup | undefined;
  gitMutationDisabled?: boolean | undefined;
  onStage?: (() => void) | undefined;
  onUnstage?: (() => void) | undefined;
  onDiscard?: (() => void) | undefined;
  onOpenInWorkspace?: (() => void) | undefined;
  openWorkspaceDisabled?: boolean | undefined;
  onOpenInEditor?: (() => void) | undefined;
  openEditorDisabled?: boolean | undefined;
  onShowInFinder?: (() => void) | undefined;
  showInFinderDisabled?: boolean | undefined;
  onQuoteToChat?: (() => void) | undefined;
  quoteDisabled?: boolean | undefined;
  onCopyRelativePath: () => void;
  onCopyAbsolutePath: () => void;
  onCopyDiff?: (() => void) | undefined;
}

/**
 * Build context menu items for a changed file row across uncommitted Git groups
 * and item-history review views.
 */
export function buildReviewFileMenuItems({
  group,
  gitMutationDisabled = false,
  onStage,
  onUnstage,
  onDiscard,
  onOpenInWorkspace,
  openWorkspaceDisabled = false,
  onOpenInEditor,
  openEditorDisabled = false,
  onShowInFinder,
  showInFinderDisabled = false,
  onQuoteToChat,
  quoteDisabled = false,
  onCopyRelativePath,
  onCopyAbsolutePath,
  onCopyDiff,
}: BuildReviewFileMenuOptions): DropdownMenuItem[] {
  const items: DropdownMenuItem[] = [];

  if (group === "changes") {
    items.push({
      key: "stage",
      label: t("暂存更改"),
      icon: <StageIcon />,
      disabled: gitMutationDisabled || !onStage,
      ...(onStage ? { onClick: onStage } : {}),
    });
  } else if (group === "staged") {
    items.push({
      key: "unstage",
      label: t("取消暂存"),
      icon: <UnstageIcon />,
      disabled: gitMutationDisabled || !onUnstage,
      ...(onUnstage ? { onClick: onUnstage } : {}),
    });
  } else if (group === "untracked") {
    items.push({
      key: "stage-untracked",
      label: t("暂存文件"),
      icon: <StageIcon />,
      disabled: gitMutationDisabled || !onStage,
      ...(onStage ? { onClick: onStage } : {}),
    });
  } else if (group === "conflicts") {
    items.push({
      key: "mark-resolved",
      label: t("标记为已解决"),
      icon: <ResolveCheckIcon />,
      disabled: gitMutationDisabled || !onStage,
      ...(onStage ? { onClick: onStage } : {}),
    });
  }

  const hasGitSegment = items.length > 0;

  items.push(
    {
      key: "open-workspace",
      label: t("在工作区中打开"),
      icon: <WorkspaceFolderMenuIcon />,
      separator: hasGitSegment,
      disabled: openWorkspaceDisabled || !onOpenInWorkspace,
      ...(onOpenInWorkspace ? { onClick: onOpenInWorkspace } : {}),
    },
    {
      key: "open-editor",
      label: t("在编辑器中打开"),
      icon: <ExternalLinkIcon />,
      disabled: openEditorDisabled || !onOpenInEditor,
      ...(onOpenInEditor ? { onClick: onOpenInEditor } : {}),
    },
  );

  if (onShowInFinder) {
    items.push({
      key: "reveal-finder",
      label: t(revealFileLabel),
      icon: <FinderIcon />,
      disabled: showInFinderDisabled,
      onClick: onShowInFinder,
    });
  }

  let quoteAdded = false;
  if (onQuoteToChat) {
    quoteAdded = true;
    items.push({
      key: "quote-chat",
      label: t("引用到对话"),
      icon: <QuoteChatIcon />,
      separator: true,
      disabled: quoteDisabled,
      onClick: onQuoteToChat,
    });
  }

  items.push(
    {
      key: "copy-relative",
      label: t("复制相对路径"),
      icon: <CopyIcon />,
      separator: !quoteAdded,
      onClick: onCopyRelativePath,
    },
    {
      key: "copy-absolute",
      label: t("复制绝对路径"),
      icon: <CopyIcon />,
      onClick: onCopyAbsolutePath,
    },
  );

  if (onCopyDiff && group !== "untracked" && group !== "conflicts") {
    items.push({
      key: "copy-diff",
      label: t("复制 Diff"),
      icon: <FileDiffIcon />,
      onClick: onCopyDiff,
    });
  }

  if (group === "changes") {
    items.push({
      key: "discard",
      label: t("放弃更改…"),
      icon: <UndoIcon />,
      separator: true,
      danger: true,
      disabled: gitMutationDisabled || !onDiscard,
      ...(onDiscard ? { onClick: onDiscard } : {}),
    });
  } else if (group === "untracked") {
    items.push({
      key: "discard-untracked",
      label: t("删除未跟踪文件…"),
      icon: <TrashIcon />,
      separator: true,
      danger: true,
      disabled: gitMutationDisabled || !onDiscard,
      ...(onDiscard ? { onClick: onDiscard } : {}),
    });
  }

  return items;
}
