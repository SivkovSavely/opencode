// Model the host's reactive store without installing Solid in the Node fixture.
let listener
let owner

export function createRoot(build) {
  const previous = owner
  const cleanups = []
  owner = cleanups
  try {
    return build(() => cleanups.splice(0).forEach((cleanup) => cleanup()))
  } finally {
    owner = previous
  }
}

export function createMemo(read) {
  let value
  function update() {
    listener = update
    value = read()
    listener = undefined
  }
  update()
  return () => value
}

export function store(data) {
  const observers = new Map()
  return new Proxy(data, {
    get(target, key) {
      if (listener && !observers.has(key)) {
        observers.set(key, listener)
        owner?.push(() => observers.delete(key))
      }
      return target[key]
    },
    set(target, key, value) {
      target[key] = value
      observers.get(key)?.()
      return true
    },
  })
}
