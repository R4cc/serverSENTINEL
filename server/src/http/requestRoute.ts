import type { FastifyRequest } from "fastify";

// Guards must not compare the raw URL: the router decodes it, so `/%61pi/users` reaches `/api/users`.
export function requestRoute(request: FastifyRequest) {
  return request.routeOptions.url ?? request.url.split("?", 1)[0];
}
