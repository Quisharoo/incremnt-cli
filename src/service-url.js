import { isIP } from 'node:net';

export const DEFAULT_SERVICE_BASE_URL = 'https://incremnt-sync.onrender.com';

function requireSecureServiceUrl(value) {
  const url = new URL(value);
  const loopback = url.hostname === 'localhost' || url.hostname === '[::1]'
    || (isIP(url.hostname) === 4 && url.hostname.startsWith('127.'));
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    const error = new Error('INCREMNT service URLs require HTTPS; HTTP is only allowed on loopback addresses.');
    error.code = 'INSECURE_SERVICE_URL';
    throw error;
  }
  return url;
}

export function fetchService(url, options = {}) {
  return globalThis.fetch(requireSecureServiceUrl(url), { ...options, redirect: 'error' });
}

export function resolveServiceUrl(baseUrl, servicePath) {
  const url = requireSecureServiceUrl(baseUrl);
  const basePath = url.pathname === '/' ? '' : url.pathname.replace(/\/+$/, '');
  const suffix = servicePath.startsWith('/') ? servicePath : `/${servicePath}`;
  url.pathname = `${basePath}${suffix}` || '/';
  return url;
}

export function resolveConfiguredBaseUrl(options = {}, session = null) {
  if (options['base-url']) return options['base-url'];
  if ('INCREMNT_BASE_URL' in process.env) return process.env.INCREMNT_BASE_URL || null;
  if (session?.transport?.baseUrl) return session.transport.baseUrl;
  return DEFAULT_SERVICE_BASE_URL;
}
