export function createAgentEventHub() {
 const subscribers = new Set()
 let seq = 0
 return {
  subscribe(listener) {
   if (typeof listener !== 'function') {
    return () => {}
   }
   subscribers.add(listener)
   return () => {
    subscribers.delete(listener)
   }
  },
  emit(event = {}) {
   const payload = {
    id: ++seq,
    timestamp: new Date().toISOString(),
    ...event,
   }
   for (const listener of Array.from(subscribers)) {
    try {
     listener(payload)
    }
    catch {
     // ignore subscriber error
    }
   }
   return payload
  },
  count() {
   return subscribers.size
  },
 }
}

export const defaultAgentEventHub = createAgentEventHub()
