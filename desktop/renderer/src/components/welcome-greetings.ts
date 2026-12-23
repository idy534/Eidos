import { t, msg, type MessageKey } from "../../../shared/i18n/index.js";
export type TimePeriodKey =
  | "dawn"
  | "morning"
  | "noon"
  | "afternoon"
  | "evening"
  | "lateNight";

export interface WelcomeGreetingParts {
  before: string;
  project?: string;
  after: string;
  text: string;
}

export interface PickWelcomeGreetingOptions {
  projectName?: string | null;
  now?: Date;
  random?: () => number;
  excludeText?: string;
}

export const GENERAL_NO_PROJECT_GREETINGS: readonly MessageKey[] = [
  msg("今天想折腾点什么？"),
  msg("今天一起做点什么？"),
  msg("有什么想法，直接丢给我"),
  msg("从哪件小事开始？"),
  msg("灵感来了？记下来一起跑"),
  msg("手头卡在哪儿了，我来看看"),
  msg("随时可以开聊，今天看什么？"),
  msg("今天想先搞定哪一件事？"),
  msg("先抛出一个念头，剩下的交给我们"),
  msg("准备好了，今天从哪儿切入？"),
  msg("想写点什么，还是先聊两句？"),
  msg("有新点子了？展开说说"),
  msg("今天打算推进点什么？"),
  msg("遇到什么有意思的问题了？"),
  msg("来吧，看看今天能捣鼓出什么"),
  msg("不着急，先说说你现在在想什么"),
  msg("脑子里转着什么想法？"),
  msg("一起把今天的待办划掉几个"),
  msg("想探索点新东西，还是接着上次继续？"),
  msg("随时待命，说吧，先动哪儿？"),
];

export const GENERAL_WITH_PROJECT_GREETINGS: readonly MessageKey[] = [
  msg("在 {project} 里折腾点什么？"),
  msg("来聊聊 {project} 吧"),
  msg("今天在 {project} 里做点什么？"),
  msg("一起打理 {project}"),
  msg("{project} 已就位，今天先动哪儿？"),
  msg("在 {project} 里搭把手"),
  msg("今天给 {project} 添点什么？"),
  msg("在 {project} 里，随时开干"),
  msg("回到 {project}，接着往下走"),
  msg("看看 {project} 今天从哪儿切入"),
  msg("一起推进 {project}"),
  msg("今天想先理顺 {project} 的哪一块？"),
  msg("在 {project} 里继续"),
  msg("打开 {project}，先看点什么？"),
  msg("{project} 里有什么想改的吗？"),
  msg("这次在 {project} 里攻克什么？"),
  msg("{project} 等着你呢，先改哪儿？"),
  msg("来给 {project} 动个小手术？"),
  msg("在 {project} 里挖点新灵感"),
  msg("今天把 {project} 往前推一小步"),
  msg("{project} 现场连线中，说吧"),
  msg("在 {project} 里修修补补，还是大干一场？"),
  msg("看看 {project} 还有哪些可以变得更好"),
  msg("关于 {project}，你现在想到什么了？"),
];

interface TimePeriodGreetingPool {
  readonly prefixes: readonly MessageKey[];
  readonly noProject: readonly MessageKey[];
  readonly withProject: readonly MessageKey[];
}

export const TIME_PERIOD_GREETINGS: Record<TimePeriodKey, TimePeriodGreetingPool> = {
  dawn: {
    prefixes: [msg("早呀"), msg("早安"), msg("起得真早"), msg("新的一天")],
    noProject: [
      msg("今天想先从哪儿开始？"),
      msg("趁脑子清醒，先搞定一件大事？"),
      msg("慢慢热个身，今天折腾点什么？"),
      msg("今天有什么好点子？"),
    ],
    withProject: [
      msg("先来看看 {project}？"),
      msg("在 {project} 里开启今天"),
      msg("趁早晨安静，推进一下 {project}？"),
      msg("今天想在 {project} 里动哪块？"),
    ],
  },
  morning: {
    prefixes: [msg("上午好"), msg("早安"), msg("状态不错吧"), msg("精力最足的时候")],
    noProject: [
      msg("今天想先啃哪块硬骨头？"),
      msg("一起把今天的节奏拉起来"),
      msg("手头先处理哪件事？"),
      msg("有什么想法，直接开聊"),
    ],
    withProject: [
      msg("一起打理 {project}"),
      msg("在 {project} 里拉满进度？"),
      msg("今天先看 {project} 的哪部分？"),
      msg("来聊聊 {project} 今天的计划"),
    ],
  },
  noon: {
    prefixes: [msg("中午好"), msg("午安"), msg("饭点前后"), msg("午休间隙")],
    noProject: [
      msg("顺手解决个小问题？"),
      msg("先记个灵感，不急着动大工程"),
      msg("轻松聊两句，或者看点简单的"),
      msg("有什么小想法想先试试？"),
    ],
    withProject: [
      msg("顺手给 {project} 收个小尾？"),
      msg("在 {project} 里做点轻松的？"),
      msg("午间速览一下 {project}？"),
      msg("趁零碎时间，看看 {project}"),
    ],
  },
  afternoon: {
    prefixes: [msg("下午好"), msg("午后时光"), msg("喝口水"), msg("接着来")],
    noProject: [
      msg("下午想推进点什么？"),
      msg("一起把灵感落成现实"),
      msg("手头还有哪件想今天搞定的事？"),
      msg("来吧，继续折腾点有意思的"),
    ],
    withProject: [
      msg("继续在 {project} 里打磨"),
      msg("下午给 {project} 推进一小步？"),
      msg("来聊聊 {project} 吧"),
      msg("在 {project} 里看看接下来做什么"),
    ],
  },
  evening: {
    prefixes: [msg("傍晚好"), msg("晚上好"), msg("收尾时间"), msg("忙了一天")],
    noProject: [
      msg("还有哪件小事想顺手了结？"),
      msg("整理一下今天的思路？"),
      msg("轻松聊点想探索的新东西"),
      msg("今天最后再推进一点？"),
    ],
    withProject: [
      msg("给 {project} 收个尾吧"),
      msg("看看 {project} 今天还能落什么地"),
      msg("在 {project} 里理一理进度？"),
      msg("晚上在 {project} 里慢悠悠改点东西"),
    ],
  },
  lateNight: {
    prefixes: [msg("夜深了"), msg("还没睡呀"), msg("深夜模式"), msg("安静的夜晚")],
    noProject: [
      msg("慢慢来，想到什么就说什么"),
      msg("深夜往往出好点子，聊聊？"),
      msg("一起安静地把这件事做完"),
      msg("不赶时间，我陪你慢慢理"),
    ],
    withProject: [
      msg("在 {project} 里慢慢打磨"),
      msg("深夜灵感，来给 {project} 记一笔？"),
      msg("陪你在 {project} 里收完这一步"),
      msg("夜深人静，正适合看看 {project}"),
    ],
  },
};

const PROJECT_TOKEN = "{project}";
const TIMED_GREETING_PROBABILITY = 0.45;

export function getTimePeriod(now: Date = new Date()): TimePeriodKey {
  const minutes = now.getHours() * 60 + now.getMinutes();
  if (minutes >= 5 * 60 && minutes < 9 * 60) return "dawn";
  if (minutes >= 9 * 60 && minutes < 11 * 60 + 30) return "morning";
  if (minutes >= 11 * 60 + 30 && minutes < 14 * 60) return "noon";
  if (minutes >= 14 * 60 && minutes < 18 * 60) return "afternoon";
  if (minutes >= 18 * 60 && minutes < 21 * 60) return "evening";
  return "lateNight";
}

function pickFrom<T>(items: readonly T[], random: () => number): T {
  const index = Math.min(items.length - 1, Math.max(0, Math.floor(random() * items.length)));
  return items[index]!;
}

function materializeTemplate(template: string, projectName: string | null): WelcomeGreetingParts {
  if (!projectName || !template.includes(PROJECT_TOKEN)) {
    return { before: template, after: "", text: template };
  }
  const [before = "", ...rest] = template.split(PROJECT_TOKEN);
  const after = rest.join(PROJECT_TOKEN);
  return {
    before,
    project: projectName,
    after,
    text: `${before}${projectName}${after}`,
  };
}

export function pickWelcomeGreeting(options: PickWelcomeGreetingOptions = {}): WelcomeGreetingParts {
  const normalizedProject = options.projectName?.trim() || null;
  const random = options.random ?? Math.random;
  const period = getTimePeriod(options.now);
  const timedPool = TIME_PERIOD_GREETINGS[period];

  let picked: WelcomeGreetingParts | undefined;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const useTimed = random() < TIMED_GREETING_PROBABILITY;
    let template: string;
    if (useTimed) {
      const prefix = pickFrom(timedPool.prefixes, random);
      const body = pickFrom(
        normalizedProject ? timedPool.withProject : timedPool.noProject,
        random,
      );
      template = t("{{prefix}}，{{body}}", { prefix: t(prefix), body: t(body) });
    } else {
      const pool = normalizedProject ? GENERAL_WITH_PROJECT_GREETINGS : GENERAL_NO_PROJECT_GREETINGS;
      template = t(pickFrom(pool, random));
    }

    picked = materializeTemplate(template, normalizedProject);
    if (!options.excludeText || picked.text !== options.excludeText) {
      return picked;
    }
  }

  return picked!;
}
