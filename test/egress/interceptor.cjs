'use strict'
/**
 * Network interceptor used by the egress tests. Loaded with require() in the
 * main thread and inside worker threads. Every outbound attempt through Node's
 * JS networking surface is recorded and then refused.
 *
 * Covered: net.Socket#connect (which net.connect, tls.connect, http(s).request
 * all reach), net.connect / net.createConnection, tls.connect, dns.lookup,
 * dns.resolve*, dns.promises.*, http(s).request / get, dgram sockets,
 * globalThis.fetch, globalThis.WebSocket.
 */
const net = require('node:net')
const tls = require('node:tls')
const dns = require('node:dns')
const http = require('node:http')
const https = require('node:https')
const dgram = require('node:dgram')
const { isMainThread, parentPort } = require('node:worker_threads')

const attempts = []
globalThis.__aegisEgressAttempts = attempts

function record(api, target) {
  const entry = { api, target: String(target ?? '') }
  attempts.push(entry)
  if (!isMainThread && parentPort) {
    try {
      parentPort.postMessage({ type: '__egress_attempt__', ...entry })
    } catch {
      // ignore
    }
  }
  const err = new Error(`egress blocked by test interceptor: ${api} ${entry.target}`)
  err.code = 'EGRESS_BLOCKED'
  return err
}

const origConnect = net.Socket.prototype.connect
net.Socket.prototype.connect = function (...args) {
  const o = args[0]
  const target = typeof o === 'object' && o ? `${o.host ?? o.path ?? ''}:${o.port ?? ''}` : String(o)
  throw record('net.Socket#connect', target)
}
void origConnect

for (const [mod, name, fns] of [
  [net, 'net', ['connect', 'createConnection']],
  [tls, 'tls', ['connect']],
  [http, 'http', ['request', 'get']],
  [https, 'https', ['request', 'get']],
]) {
  for (const fn of fns) {
    mod[fn] = function (...args) {
      const a = args[0]
      const target = a instanceof URL ? a.toString() : typeof a === 'object' && a ? a.host ?? a.hostname ?? a.path : a
      throw record(`${name}.${fn}`, target)
    }
  }
}

for (const fn of ['lookup', 'resolve', 'resolve4', 'resolve6', 'resolveAny', 'resolveTxt', 'resolveSrv', 'reverse']) {
  dns[fn] = function (host) {
    throw record(`dns.${fn}`, host)
  }
  if (dns.promises && dns.promises[fn]) {
    dns.promises[fn] = async function (host) {
      throw record(`dns.promises.${fn}`, host)
    }
  }
}

dgram.createSocket = function () {
  throw record('dgram.createSocket', '')
}

globalThis.fetch = async function (input) {
  throw record('fetch', input instanceof URL ? input.toString() : typeof input === 'string' ? input : input?.url)
}
globalThis.WebSocket = class {
  constructor(url) {
    throw record('WebSocket', url)
  }
}

module.exports = { attempts }
