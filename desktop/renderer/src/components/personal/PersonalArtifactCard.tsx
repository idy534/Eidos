import { useEffect, useState } from "react";
import type { PersonalAttachment, PersonalFile, PersonalWork } from "../../../../shared/personal.js";
import { pathBasename } from "../../platform.js";
import { ImageLightbox } from "../ImageLightbox.js";
import { WorkspaceFileIcon } from "../WorkspaceFileIcon.js";
import {
  fileExtensionLabel,
  formatBytesCompact,
  isImageAttachment,
  isImageFileName,
} from "./personal-helpers.js";
import type { OpenPersonalFile } from "./PersonalFilePreview.js";
import { t } from "../../../../shared/i18n/index.js";

interface ExcerptLine { text: string; heading: boolean }

function previewExcerpt(content: string | undefined, markdown: boolean): ExcerptLine[] {
  if (!content) return [];
  const heading = /^#{1,6}\s+/;
  return content
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => markdown
      ? { text: line.replace(heading, "").replace(/^(?:>\s?)+/, "").trimEnd(), heading: heading.test(line) }
      : { text: line.trimEnd(), heading: false })
    .filter((line, index, arr) => line.text.trim() !== "" || (index > 0 && arr[index - 1]?.text.trim() !== ""))
    .slice(0, 7);
}

/**
 * Delivered file inside a Personal chat turn:
 * - Images render as a standalone rounded media bubble (no outer chat bubble chrome) with Eidos ImageLightbox.
 * - Documents/code render as a Muse-style inline document preview card with lazy workspace snippet + WorkspaceFileIcon.
 */
export function PersonalFileBubble({
  file,
  work,
  onOpenFile,
}: {
  file: PersonalFile;
  work: PersonalWork;
  onOpenFile: OpenPersonalFile;
}) {
  const isImage = isImageFileName(file.path);
  const label = file.title?.trim() || pathBasename(file.path);
  const ext = fileExtensionLabel(file.path);
  const sizeLabel = formatBytesCompact(file.sizeBytes);

  const [imageUrl, setImageUrl] = useState<string | null>(null);
  const [imageFailed, setImageFailed] = useState(false);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [snippetLines, setSnippetLines] = useState<ExcerptLine[]>([]);

  useEffect(() => {
    if (!isImage) return;
    if (typeof window.eidosRuntime?.prepareWorkspacePreview !== "function") return;
    let live = true;
    let created: string | null = null;
    void window.eidosRuntime
      .prepareWorkspacePreview(
        work.sessionId,
        file.path,
        file.version,
        file.executionRoot,
        work.projectId ?? undefined,
      )
      .then((url) => {
        created = url;
        if (live) {
          setImageUrl(url);
          setImageFailed(!url);
        } else if (url && typeof window.eidosRuntime?.releaseWorkspacePreview === "function") {
          void window.eidosRuntime.releaseWorkspacePreview(url).catch(() => {});
        }
      })
      .catch(() => {
        if (live) setImageFailed(true);
      });
    return () => {
      live = false;
      if (created && typeof window.eidosRuntime?.releaseWorkspacePreview === "function") {
        void window.eidosRuntime.releaseWorkspacePreview(created).catch(() => {});
      }
    };
  }, [isImage, work.sessionId, work.projectId, file.path, file.version, file.executionRoot]);

  useEffect(() => {
    if (isImage) return;
    if (typeof window.eidosRuntime?.readWorkspaceFilePreview !== "function") return;
    let live = true;
    void window.eidosRuntime
      .readWorkspaceFilePreview(
        work.sessionId,
        file.path,
        file.executionRoot,
        work.projectId ?? undefined,
      )
      .then((preview) => {
        if (!live) return;
        // The source of a web page says nothing about how it looks.
        if (preview.content && preview.kind !== "html") {
          setSnippetLines(previewExcerpt(preview.content, preview.kind === "markdown"));
        }
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [isImage, work.sessionId, work.projectId, file.path, file.executionRoot]);

  if (isImage) {
    return (
      <>
        <button
          type="button"
          className="personal-media-bubble personal-media-bubble--agent"
          title={file.path}
          aria-label={t("查看图片 {{label}}", { label })}
          onClick={() => {
            if (imageUrl) setLightboxOpen(true);
            else onOpenFile(file, work);
          }}
        >
          {imageUrl ? (
            <img src={imageUrl} alt={label} loading="lazy" />
          ) : (
            <span className="personal-media-fallback">
              <WorkspaceFileIcon name={file.path} size={22} />
              <span className="personal-media-fallback-name">{label}</span>
              <span className="personal-media-fallback-meta">
                {imageFailed ? t("图片预览不可用") : t("正在加载图片…")}
              </span>
            </span>
          )}
          <span className="personal-media-badge" aria-hidden="true">
            {t("查看大图")}
          </span>
        </button>
        {lightboxOpen && (
          <ImageLightbox
            images={[
              {
                name: label,
                url: imageUrl ?? undefined,
                status: imageFailed ? t("无法预览图片") : t("正在加载图片…"),
                failed: imageFailed,
              },
            ]}
            onClose={() => setLightboxOpen(false)}
          />
        )}
      </>
    );
  }

  return (
    <button
      type="button"
      className="personal-artifact-card"
      title={file.path}
      onClick={() => onOpenFile(file, work)}
    >
      {snippetLines.length > 0 && (
        <div className="personal-artifact-preview" aria-hidden="true">
          {snippetLines.map((line, idx) => (
            <div key={idx} className={line.heading ? "personal-artifact-preview-title" : "personal-artifact-preview-line"}>
              {line.text || "\u00A0"}
            </div>
          ))}
        </div>
      )}
      <div className="personal-artifact-footer">
        <span className="personal-artifact-icon" aria-hidden="true">
          <WorkspaceFileIcon name={file.path} size={20} />
        </span>
        <span className="personal-artifact-meta">
          <span className="personal-artifact-name">{label}</span>
          <span className="personal-artifact-sub">
            {[ext, sizeLabel].filter(Boolean).join(" · ")}
          </span>
        </span>
      </div>
    </button>
  );
}

/**
 * User-attached image or file in a Personal chat turn:
 * - Images render as standalone rounded media bubbles on the user side, opening in Eidos ImageLightbox.
 * - Other attachments render as quiet inline pills.
 */
export function PersonalAttachmentBubble({ attachment }: { attachment: PersonalAttachment }) {
  const isImage = isImageAttachment(attachment);
  const [imageUrl, setImageUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [lightboxOpen, setLightboxOpen] = useState(false);

  useEffect(() => {
    if (!isImage) return;
    if (typeof window.eidosRuntime?.prepareInputPreview !== "function") return;
    let live = true;
    let created: string | null = null;
    void window.eidosRuntime
      .prepareInputPreview(attachment.id)
      .then((url) => {
        created = url;
        if (live) setImageUrl(url);
        else if (typeof window.eidosRuntime?.releaseInputPreview === "function") {
          void window.eidosRuntime.releaseInputPreview(url).catch(() => {});
        }
      })
      .catch(() => {
        if (live) setFailed(true);
      });
    return () => {
      live = false;
      if (created && typeof window.eidosRuntime?.releaseInputPreview === "function") {
        void window.eidosRuntime.releaseInputPreview(created).catch(() => {});
      }
    };
  }, [isImage, attachment.id]);

  if (!isImage) {
    return (
      <span className="personal-attachment-pill" title={attachment.path ?? attachment.label}>
        <WorkspaceFileIcon name={attachment.path ?? attachment.label} size={14} />
        <span>{attachment.label}</span>
      </span>
    );
  }

  return (
    <>
      <button
        type="button"
        className="personal-media-bubble personal-media-bubble--user"
        aria-label={t("查看已发送图片 {{label}}", { label: attachment.label })}
        onClick={() => {
          if (imageUrl) setLightboxOpen(true);
        }}
      >
        {imageUrl ? (
          <img src={imageUrl} alt={attachment.label} loading="lazy" />
        ) : (
          <span className="personal-media-fallback">
            <WorkspaceFileIcon name={attachment.path ?? attachment.label} size={20} />
            <span className="personal-media-fallback-name">{attachment.label}</span>
            {failed && <span className="personal-media-fallback-meta">{t("图片预览不可用")}</span>}
          </span>
        )}
        {imageUrl && (
          <span className="personal-media-badge" aria-hidden="true">
            {t("查看大图")}
          </span>
        )}
      </button>
      {lightboxOpen && (
        <ImageLightbox
          images={[
            {
              name: attachment.label,
              url: imageUrl ?? undefined,
              status: failed ? t("无法加载原图预览") : t("正在读取图片预览…"),
              failed,
            },
          ]}
          onClose={() => setLightboxOpen(false)}
        />
      )}
    </>
  );
}
