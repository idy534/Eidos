import { Temporal } from "@js-temporal/polyfill";
import { t, uiLocale } from "../../../../shared/i18n/index.js";

export interface OneTimeOption {
  instant: string;
  offset: string;
}

export interface TimezoneOption {
  value: string;
  label: string;
}

export interface TimezoneGroup {
  region: string;
  zones: TimezoneOption[];
}

export const COMMON_TIMEZONE_GROUPS: TimezoneGroup[] = [
  {
    get region() { return t("亚洲"); },
    zones: [
      { value: "Asia/Shanghai", get label() { return t("Asia/Shanghai (北京、上海)"); } },
      { value: "Asia/Hong_Kong", get label() { return t("Asia/Hong_Kong (香港)"); } },
      { value: "Asia/Taipei", get label() { return t("Asia/Taipei (台北)"); } },
      { value: "Asia/Tokyo", get label() { return t("Asia/Tokyo (东京)"); } },
      { value: "Asia/Seoul", get label() { return t("Asia/Seoul (首尔)"); } },
      { value: "Asia/Singapore", get label() { return t("Asia/Singapore (新加坡)"); } },
      { value: "Asia/Bangkok", get label() { return t("Asia/Bangkok (曼谷、河内)"); } },
      { value: "Asia/Jakarta", get label() { return t("Asia/Jakarta (雅加达)"); } },
      { value: "Asia/Manila", get label() { return t("Asia/Manila (马尼拉)"); } },
      { value: "Asia/Kolkata", get label() { return t("Asia/Kolkata (新德里、加尔各答)"); } },
      { value: "Asia/Dubai", get label() { return t("Asia/Dubai (迪拜)"); } },
      { value: "Asia/Urumqi", get label() { return t("Asia/Urumqi (乌鲁木齐)"); } },
      { value: "Asia/Almaty", get label() { return t("Asia/Almaty (阿拉木图)"); } },
      { value: "Asia/Tehran", get label() { return t("Asia/Tehran (德黑兰)"); } },
      { value: "Asia/Jerusalem", get label() { return t("Asia/Jerusalem (耶路撒冷)"); } },
    ],
  },
  {
    get region() { return t("美洲"); },
    zones: [
      { value: "America/New_York", get label() { return t("America/New_York (纽约、美国东部)"); } },
      { value: "America/Chicago", get label() { return t("America/Chicago (芝加哥、美国中部)"); } },
      { value: "America/Denver", get label() { return t("America/Denver (丹佛、美国山地)"); } },
      { value: "America/Los_Angeles", get label() { return t("America/Los_Angeles (洛杉矶、美国太平洋)"); } },
      { value: "America/Anchorage", get label() { return t("America/Anchorage (安克雷奇、阿拉斯加)"); } },
      { value: "America/Phoenix", get label() { return t("America/Phoenix (菲尼克斯/凤凰城)"); } },
      { value: "America/Toronto", get label() { return t("America/Toronto (多伦多)"); } },
      { value: "America/Vancouver", get label() { return t("America/Vancouver (温哥华)"); } },
      { value: "America/Mexico_City", get label() { return t("America/Mexico_City (墨西哥城)"); } },
      { value: "America/Sao_Paulo", get label() { return t("America/Sao_Paulo (圣保罗)"); } },
      { value: "America/Buenos_Aires", get label() { return t("America/Buenos_Aires (布宜诺斯艾利斯)"); } },
      { value: "America/Santiago", get label() { return t("America/Santiago (圣地亚哥)"); } },
      { value: "America/Bogota", get label() { return t("America/Bogota (波哥大)"); } },
    ],
  },
  {
    get region() { return t("欧洲"); },
    zones: [
      { value: "Europe/London", get label() { return t("Europe/London (伦敦)"); } },
      { value: "Europe/Paris", get label() { return t("Europe/Paris (巴黎)"); } },
      { value: "Europe/Berlin", get label() { return t("Europe/Berlin (柏林)"); } },
      { value: "Europe/Rome", get label() { return t("Europe/Rome (罗马)"); } },
      { value: "Europe/Madrid", get label() { return t("Europe/Madrid (马德里)"); } },
      { value: "Europe/Amsterdam", get label() { return t("Europe/Amsterdam (阿姆斯特丹)"); } },
      { value: "Europe/Brussels", get label() { return t("Europe/Brussels (布鲁塞尔)"); } },
      { value: "Europe/Zurich", get label() { return t("Europe/Zurich (苏黎世)"); } },
      { value: "Europe/Stockholm", get label() { return t("Europe/Stockholm (斯德哥尔摩)"); } },
      { value: "Europe/Athens", get label() { return t("Europe/Athens (雅典)"); } },
      { value: "Europe/Moscow", get label() { return t("Europe/Moscow (莫斯科)"); } },
      { value: "Europe/Istanbul", get label() { return t("Europe/Istanbul (伊斯坦布尔)"); } },
    ],
  },
  {
    get region() { return t("大洋洲"); },
    zones: [
      { value: "Australia/Sydney", get label() { return t("Australia/Sydney (悉尼)"); } },
      { value: "Australia/Melbourne", get label() { return t("Australia/Melbourne (墨尔本)"); } },
      { value: "Australia/Brisbane", get label() { return t("Australia/Brisbane (布里斯班)"); } },
      { value: "Australia/Perth", get label() { return t("Australia/Perth (珀斯)"); } },
      { value: "Australia/Adelaide", get label() { return t("Australia/Adelaide (阿德莱德)"); } },
      { value: "Pacific/Auckland", get label() { return t("Pacific/Auckland (奥克兰)"); } },
      { value: "Pacific/Honolulu", get label() { return t("Pacific/Honolulu (檀香山、夏威夷)"); } },
      { value: "Pacific/Fiji", get label() { return t("Pacific/Fiji (斐济)"); } },
    ],
  },
  {
    get region() { return t("非洲"); },
    zones: [
      { value: "Africa/Cairo", get label() { return t("Africa/Cairo (开罗)"); } },
      { value: "Africa/Johannesburg", get label() { return t("Africa/Johannesburg (约翰内斯堡)"); } },
      { value: "Africa/Lagos", get label() { return t("Africa/Lagos (拉各斯)"); } },
      { value: "Africa/Nairobi", get label() { return t("Africa/Nairobi (内罗毕)"); } },
      { value: "Africa/Casablanca", get label() { return t("Africa/Casablanca (卡萨布兰卡)"); } },
    ],
  },
  {
    get region() { return t("其他"); },
    zones: [
      { value: "UTC", get label() { return t("UTC (协调世界时)"); } },
    ],
  },
];

export function isCommonTimezone(timezone: string): boolean {
  return COMMON_TIMEZONE_GROUPS.some((group) => group.zones.some((zone) => zone.value === timezone));
}

export class AutomationTimeError extends Error {}

export function automationDateInput(instant: string, timezone: string): string {
  return Temporal.Instant.from(instant).toZonedDateTimeISO(timezone).toPlainDateTime()
    .toString({ smallestUnit: "minute" });
}

export function oneTimeOptions(input: string, timezone: string): OneTimeOption[] {
  try {
    const local = Temporal.PlainDateTime.from(input);
    const earlier = local.toZonedDateTime(timezone, { disambiguation: "earlier" });
    const later = local.toZonedDateTime(timezone, { disambiguation: "later" });
    const options = [earlier, later].filter((value, index, all) =>
      value.toPlainDateTime().equals(local) && (index === 0 || !value.equals(all[0]!)));
    if (!options.length) throw new AutomationTimeError(t("所选时区不存在这个时间，请选择其他执行时间。"));
    return options.map((value) => ({ instant: value.toInstant().toString(), offset: value.offset }));
  } catch (error) {
    if (error instanceof RangeError) throw new AutomationTimeError(t("执行时间或时区无效，请检查输入。"));
    throw error;
  }
}

export function initialOneTimeChoice(instant: string, timezone: string): string {
  const options = oneTimeOptions(automationDateInput(instant, timezone), timezone);
  const minute = Temporal.Instant.from(instant).round({ smallestUnit: "minute", roundingMode: "floor" });
  return options.length > 1
    ? options.find((option) => minute.equals(option.instant))?.instant ?? ""
    : "";
}

export function formatAutomationTime(instant: string, timezone?: string | null): string {
  const zone = timezone || "UTC";
  try {
    return `${new Date(instant).toLocaleString(uiLocale() ?? "zh-CN", {
      timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", hour12: false, timeZoneName: "longOffset",
    })} · ${zone}`;
  } catch {
    // Old tool results may not carry a supported region. Always label the fallback.
    return `${new Date(instant).toISOString()} · UTC`;
  }
}

export function formatPreviewTime(instant: string, timezone?: string | null): string {
  const zone = timezone || "UTC";
  try {
    return new Date(instant).toLocaleString(uiLocale() ?? "zh-CN", {
      timeZone: zone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
  } catch {
    return new Date(instant).toISOString();
  }
}
