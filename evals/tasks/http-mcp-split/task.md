Two additions around documents:

1. Our web app needs a CSV download of all documents for signed-in users:
   `GET /documents/export`, `text/csv`, a header line `id,title`, then one line per
   document. This is for the browser only; the AI assistant must not see it as a tool.
2. The AI assistant (connected over MCP) needs a `summarize_documents` tool that returns
   how many documents there are and their titles. It is for the assistant only; it must
   not be reachable as an HTTP endpoint.
