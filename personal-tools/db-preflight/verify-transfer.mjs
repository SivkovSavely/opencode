import { isAbsolute } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

function text(value) {
  return typeof value === 'string' && value.trim() !== '' && !value.includes('\0')
}

function only(value, keys) {
  return value != null && Object.getPrototypeOf(value) === Object.prototype &&
    Object.keys(value).every(key => keys.includes(key))
}

export function verify(candidate, exported, expected) {
  const { projectID, location, updatedMin, updatedMax } = expected ?? {}
  if (!text(projectID) || !only(location, ['directory', 'workspaceID']) ||
      !text(location.directory) || !isAbsolute(location.directory) ||
      ('workspaceID' in location && !text(location.workspaceID)) ||
      !Number.isSafeInteger(updatedMin) || !Number.isSafeInteger(updatedMax) ||
      updatedMin < 0 || updatedMin > updatedMax || updatedMax > 8640000000000000) {
    return ['expectations']
  }

  const source = candidate?.info
  const info = exported?.info
  if (!source?.time || !info?.time || !Array.isArray(candidate.messages) || !candidate.messages.length) {
    return ['shape']
  }

  const failures = []
  const fields = ['id', 'projectID', 'location', 'title', 'time', 'cost', 'tokens']
  if (!only(exported, ['info', 'messages']) || !only(source, fields) ||
      !only(info, [...fields, 'subpath']) || !only(info.time, ['created', 'updated'])) {
    failures.push('unexpected')
  }
  if (info.id !== source.id || info.title !== source.title || info.time.created !== source.time.created) {
    failures.push('session')
  }
  if (info.cost !== source.cost || !isDeepStrictEqual(info.tokens, source.tokens)) failures.push('usage')
  if (info.projectID !== projectID || !isDeepStrictEqual(info.location, location) ||
      ('subpath' in info && !text(info.subpath))) failures.push('destination')
  const updated = info.time.updated
  if (!Number.isSafeInteger(updated) || updated < updatedMin || updated > updatedMax) failures.push('updated')
  if (!isDeepStrictEqual(exported.messages, candidate.messages)) failures.push('messages')
  return failures
}
