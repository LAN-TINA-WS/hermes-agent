/**
 * Helpers for Electron net.request calls that ride the OAuth session partition.
 *
 * Electron's ClientRequest forbids app-set restricted headers such as
 * Content-Length. Let Chromium frame the body itself; only set the JSON content
 * type here.
 */

function serializeJsonBody(body) {
  return body === undefined ? undefined : Buffer.from(JSON.stringify(body))
}

function setJsonRequestHeaders(request) {
  request.setHeader('Content-Type', 'application/json')
}

function buildFetchJsonHeaders({
  contentType,
  token,
  bearer,
  bodyLength
}: {
  contentType: string
  token?: string | null
  bearer?: string | null
  bodyLength?: number | null
}): Record<string, string> {
  return {
    'Content-Type': contentType,
    ...(token ? { 'X-Hermes-Session-Token': token } : {}),
    ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
    ...(bodyLength !== undefined && bodyLength !== null ? { 'Content-Length': String(bodyLength) } : {})
  }
}

export { buildFetchJsonHeaders, serializeJsonBody, setJsonRequestHeaders }
