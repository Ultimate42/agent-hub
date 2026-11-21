// One `upgrade` listener for every WebSocket endpoint of the hub, routed by path.
//
// Two WebSocketServer objects attached with `{server, path}` both listen to `upgrade`, and the `ws` library answers
// 400 and destroys the socket of every request whose path is not its own (shouldHandle -> abortHandshake): the second
// endpoint would break the first. So every server runs with `noServer: true`, and this listener hands each request to
// the one handler of its path. An unknown path gets a 404 and is closed.

/**
 * routes: {'/ws': (req, socket, head, path) => void, ...}. Returns the listener (already attached to `server`).
 */
export function routeUpgrades(server, routes) {
  const listener = (req, socket, head) => {
    let path;
    try { path = new URL(req.url, 'http://localhost').pathname; } catch { path = null; }
    const handler = path && Object.hasOwn(routes, path) ? routes[path] : null;
    if (!handler) {
      try { socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'); } catch { /* gone */ }
      socket.destroy();
      return;
    }
    socket.on('error', () => socket.destroy());   // a client that resets during the handshake must not crash the hub
    handler(req, socket, head, path);
  };
  server.on('upgrade', listener);
  return listener;
}
