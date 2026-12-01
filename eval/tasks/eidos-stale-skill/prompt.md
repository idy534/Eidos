A script rewrote the instructions for a Skill while a Run was active. When I steered the Run to use that Skill, the entire Run failed with `SKILL_SNAPSHOT_INVALID`. The same failure can happen when a Run starts and the selected Skill has changed since the catalog was read.

An existing Run should continue without following the changed instructions. An explicit read should tell the agent that the Skill changed. A new Run should be able to use the updated Skill. A missing or ambiguous Skill should still be reported as an error.
