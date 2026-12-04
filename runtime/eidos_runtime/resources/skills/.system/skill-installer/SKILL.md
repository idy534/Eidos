---
name: skill-installer
description: Install a complete Eidos user skill from an exact public GitHub tree URL or a local skill directory, such as one under ~/.agents/skills. Use when a user asks to install a skill, or to make a skill that another tool installed available to Eidos.
---

# Skill Installer

Install user skills into `${EIDOS_DATA_DIR:-$HOME/.eidos}/skills/<skill-name>`. Never write to the managed `.system` directory.

Use the built-in `skill_install` tool. Do not use Agent Shell, `skill_create`, manual file writes, `git`, `curl`, or Python download snippets for installation.

## Install from GitHub

Call `skill_install` once with the exact HTTPS GitHub tree URL supplied by the user:

```json
{
  "url": "https://github.com/<owner>/<repo>/tree/<ref>/<path-to-skill>"
}
```

Eidos first asks for one-time network approval limited to `codeload.github.com:443`. After downloading and validating the full package, Eidos shows the target skill tree for a separate Eidos State write approval. Treat either rejection as final.

## Install from a local directory

When a skill already exists on this computer, for example one that another tool installed under `~/.agents/skills/<skill-name>`, call `skill_install` once with its absolute directory path:

```json
{
  "path": "/Users/<user>/.agents/skills/<skill-name>"
}
```

The directory name must match the `name` in its `SKILL.md`. Eidos copies the complete tree, including `references/`, `scripts/` and `assets/`, and shows it for one Eidos State write approval. No network approval is needed. Do not rewrite or summarize the skill with `skill_create`, and do not leave the new skill pointing back at the original directory.

The Runtime validates the GitHub URL, archive paths, symlinks, special files, size limits, `SKILL.md` metadata, destination collision, ownership, private staging, and atomic rename. The complete skill tree is preserved, including valid `scripts/`, `references/`, `assets/`, and other bundled resources.

## Limits

- Install one skill directory per call, from either `url` or `path`.
- Require an exact `/tree/<ref>/<path>` URL for GitHub.
- A local directory must not contain links, special files or files owned by another user, and cannot be inside the Eidos data directory.
- Do not install or overwrite `.system` skills.
- Do not replace an existing user skill.
- Private repositories and curated remote listing are not supported by this tool version.

After success, tell the user the skill is available to a newly started Run. The current Run keeps its frozen Skill snapshot.
