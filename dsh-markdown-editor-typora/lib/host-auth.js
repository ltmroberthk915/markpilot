/** DSH 0.3 仅接收 WebServer 通过 required 路由传入的 Peer。 */
export function isLiveOwnerPeer(peer) {
  return peer?.principal?.kind === 'owner'
    && typeof peer.id === 'string' && peer.id.trim().length > 0
    && peer.signal?.aborted === false
    && typeof peer.signal.addEventListener === 'function'
    && typeof peer.signal.removeEventListener === 'function';
}

/** DSH 0.2 的两参数路由需要这个旧接口。 */
export function hostAuthCapability(connection) {
  return typeof connection?.requestRejection === 'function';
}

// WebServer 已校验来源和凭据，不再二次 admit。同一请求的无效身份不可降级。
// 只有旧版两参数调用才使用 connection，既不采信请求中的身份，也不自行放行回环地址。
export function hostRequestRejection(req, peer, connectionProvider) {
  const forbidden = { status: 403, code: 'forbidden' };
  if (peer !== undefined) return isLiveOwnerPeer(peer) ? undefined : forbidden;
  let connection;
  try { connection = connectionProvider(); } catch { connection = undefined; }
  if (!hostAuthCapability(connection)) return { status: 503, code: 'host-auth-unavailable' };
  try {
    const rejection = connection.requestRejection(req);
    if (rejection === undefined) return undefined;
    if (rejection === 401) return { status: 401, code: 'unauthorized' };
  } catch { /* 宿主认证抛错，拒绝访问。 */ }
  return forbidden;
}
