// IndexedDB stores RVF bytes only. The guest filesystem and login state never enter it.
async function access(mode, operation) {
  const db = await new Promise((resolve, reject) => {
    const open = indexedDB.open("rvm-agent-memory", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("rvf");
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction("rvf", mode);
      const request = operation(tx.objectStore("rvf"));
      tx.oncomplete = () => resolve(request.result);
      tx.onabort = () =>
        reject(tx.error || new Error("RVF checkpoint aborted"));
    });
  } finally {
    db.close();
  }
}
export const readCheckpoint = () =>
  access("readonly", (store) => store.get("memory"));
export const saveCheckpoint = (bytes) =>
  access("readwrite", (store) => store.put(bytes, "memory"));
export const forgetCheckpoint = () =>
  access("readwrite", (store) => store.delete("memory"));
