// Keep input order while starting the next read as soon as a worker is free.
export async function mapConcurrent(items, limit, read) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      try { results[index] = await read(items[index], index); }
      catch (error) { next = items.length; throw error; }
    }
  }));
  return results;
}
