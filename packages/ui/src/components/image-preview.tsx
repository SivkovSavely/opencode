import { Dialog as Kobalte } from "@kobalte/core/dialog"
import { useI18n } from "../context/i18n"
import { IconButton } from "./icon-button"
import type { JSX } from "solid-js"

export interface ImagePreviewProps {
  src?: string
  alt?: string
  children?: JSX.Element
  footer?: JSX.Element
}

export function ImagePreview(props: ImagePreviewProps) {
  const i18n = useI18n()
  return (
    <div data-component="image-preview" data-expanded={"children" in props || undefined}>
      <div data-slot="image-preview-container">
        <Kobalte.Content
          data-slot="image-preview-content"
          aria-label={props.src ? `${i18n.t("ui.imagePreview.alt")} ${props.alt ?? ""}` : props.alt}
        >
          <div data-slot="image-preview-header">
            <Kobalte.CloseButton
              data-slot="image-preview-close"
              as={IconButton}
              icon="close"
              variant="ghost"
              aria-label={i18n.t("ui.common.close")}
            />
          </div>
          {props.children ?? (
            <div data-slot="image-preview-body">
              {props.src ? (
                <img src={props.src} alt={props.alt ?? i18n.t("ui.imagePreview.alt")} data-slot="image-preview-image" />
              ) : (
                props.alt
              )}
            </div>
          )}
          {props.footer}
        </Kobalte.Content>
      </div>
    </div>
  )
}
