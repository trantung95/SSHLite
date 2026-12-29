import { AuthenticationError, ConnectionError, SSHError } from '../types';

/** What a failure on the way to a server says about the next try. */
interface RouteFailure {
  /** Trying again will not help: something has to be changed first. */
  permanent: boolean;
}

const failures = new WeakMap<Error, RouteFailure>();

/**
 * True when the error comes from a jump host or a proxy. It says nothing about the login of the
 * server itself, so no saved password of that server may be removed or asked for again.
 */
export function isRouteError(error: unknown): boolean {
  return error instanceof Error && failures.has(error);
}

export function isPermanentRouteError(error: unknown): boolean {
  return error instanceof Error && !!failures.get(error)?.permanent;
}

export function routeError(message: string, o: { permanent?: boolean; login?: boolean; cause?: Error } = {}): SSHError {
  const error = o.login ? new AuthenticationError(message, o.cause) : new ConnectionError(message, o.cause);
  failures.set(error, { permanent: !!(o.permanent || o.login) });
  return error;
}

/** The user said no, or disconnected. */
export function cancelledError(message: string): SSHError {
  return new SSHError(message, 'CANCELLED');
}

/** The error of a login to a jump host, with the name of that jump host in front. */
export function jumpHostError(name: string, error: Error): Error {
  if (isRouteError(error) || (error as SSHError).code === 'CANCELLED') {
    return error; // from a jump host before this one, which is named in it
  }
  return routeError(`Jump host ${name}: ${error.message}`, {
    login: error instanceof AuthenticationError,
    permanent: /host denied|marked as revoked|host key verification|enotfound|getaddrinfo/i.test(error.message),
    cause: (error as SSHError).cause as Error | undefined,
  });
}
