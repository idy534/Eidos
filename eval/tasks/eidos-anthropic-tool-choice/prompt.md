Model-assisted context compaction fails on the Claude 5.x presets when it asks the model to return a summary through a required tool. The same compaction request works with other providers.

Claude should be able to return a valid summary through the requested tool. Eidos should still check that the response contains the expected single tool call. Requests to other providers should keep their existing required-tool behavior.
