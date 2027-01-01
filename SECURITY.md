# Security policy

Spall's job is to keep each account inside its scope, so any way to read, list, count, search or write something an account wasn't granted is a vulnerability. So is anything that reveals a hidden path's existence beyond the known cases in [api-design.md](api-design.md#known-leaks-by-design).

## Request logs

Spall logs full request URLs by default, including search questions in `q`. This applies to rejected requests and to REST calls made by MCP tools too. Set `server.log_queries: false` to redact `q` and hide the question in unexpected search errors. Paths and other URL parameters remain visible. Restrict access to server logs, redact reverse proxy logs separately and consider shell and client history.

## Optional embeddings

Enabling [search by meaning](README.md#search-by-meaning) gives the configured provider access to note titles and Markdown body passages readable by **any** account and to plain hybrid search questions. Background indexing starts without a search. New grants can send old notes. Bodies may contain literal private links, imports, credentials or other sensitive material. Spall does not follow links to gather more text. Keep sensitive paths in `embeddings.exclude` if they must remain searchable only by word.

- Use a trusted provider. Check retention, billing and who can inspect its logs. Use HTTPS off-host. Supply the API key through a server environment variable. Redirects fail. A grant change cannot recall inputs already sent.
- Protect the owner-only cache like the vault. Vectors and content hashes can reveal information even without plaintext. Use a dedicated directory outside the vault and sync roots. Stop the service before manually clearing it. Old cache locations and backups may retain vectors.
- Each request ranks only its readable notes. Counts, paging, weak warnings and coverage are scoped too. Shared compute and provider queues can still affect latency. Embedding logs contain only coarse progress and failure messages. The request logging setting has no effect on what Spall sends to the provider.
- Treat retrieved snippets and headings as untrusted note content. Keep MCP fencing on. Read and verify the source before acting on a result, especially a weak match.

## Reporting

Please **don't open a public issue**. Report privately through GitHub: **Security → Report a vulnerability** on [ikaros-labs/spall](https://github.com/ikaros-labs/spall/security/advisories/new).

Include the version (or image tag), the relevant part of the config (redact tokens and hashes), the request and what it revealed. You should get a reply within a week. Fixes are released as a patch version and credited in the advisory unless you'd rather not be named.

## Supported versions

Only the latest release gets security fixes.
