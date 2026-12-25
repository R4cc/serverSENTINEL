const target = window as any;
const pending: Array<{ path: string; method: string; resolve: (response: Response) => void }> = [];
window.fetch = (path, init) => new Promise((resolve) => {
  pending.push({ path: String(path), method: init?.method ?? "GET", resolve });
});
target.pending = pending;
target.reply = (index: number, body: unknown, status = 200) => pending[index].resolve(new Response(JSON.stringify(body), { status }));
