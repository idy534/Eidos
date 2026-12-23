import { t } from "../../../../shared/i18n/index.js";
interface Props {
  supportsImages: boolean;
  supportsToolCall?: boolean;
  disabled: boolean;
  onImagesChange: (value: boolean) => void;
  onToolCallChange?: (value: boolean) => void;
}

const iconProps = { className: "custom-model-check__icon", viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", strokeWidth: 1.6, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true } as const;
const TextIcon = () => <svg {...iconProps}><path d="M3 3.5h10M8 3.5v9" /></svg>;
const ImageIcon = () => <svg {...iconProps}><rect x="2" y="3" width="12" height="10" rx="2" /><circle cx="6" cy="6.6" r="1.2" /><path d="m2.5 11.5 3.3-3.1 2.4 2.2 2-1.7 3.3 2.6" /></svg>;
const ToolIcon = () => <svg {...iconProps}><path d="M9.8 2.6a3.2 3.2 0 0 0-3.9 4.1L2.6 10a1.4 1.4 0 0 0 2 2l3.3-3.3a3.2 3.2 0 0 0 4.1-3.9l-1.9 1.9-1.6-.4-.4-1.6Z" /></svg>;

export function ModelInputTypes({ supportsImages, supportsToolCall = true, disabled, onImagesChange, onToolCallChange }: Props) {
  return <div className="custom-model-capabilities"><span>{t("输入类型")}</span><div>
    <label className="custom-model-check" data-locked=""><input type="checkbox" checked disabled /><TextIcon />{t("文本")}</label>
    <label className="custom-model-check"><input type="checkbox" checked={supportsImages} disabled={disabled} onChange={event => onImagesChange(event.target.checked)} /><ImageIcon />{t("图像")}</label>
    {onToolCallChange && (
      <label className="custom-model-check"><input type="checkbox" checked={supportsToolCall} disabled={disabled} onChange={event => onToolCallChange(event.target.checked)} /><ToolIcon />{t("支持工具调用")}</label>
    )}
  </div></div>;
}
