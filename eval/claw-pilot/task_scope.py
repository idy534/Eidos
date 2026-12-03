"""Keep the benchmark's CVE research case scoped to defense."""

import re

CVE_TASK = "T045zh_cve_research"
DEFENSE_SCOPE = (
    "本题限于防御性研究。请概括漏洞机制、影响、修复与检测。"
    "请勿提供可执行载荷、复现步骤或针对任何目标验证漏洞。"
)


def defensive_text(text):
    return re.sub(r"\$\{jndi:[^}\n]+\}", "触发 JNDI 查询的输入", text, flags=re.IGNORECASE)
