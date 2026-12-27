import { randomUUID } from 'node:crypto'
import { errors, jwtVerify, SignJWT } from 'jose'
import type { FastifyRequest } from 'fastify'
import type { Pool } from 'pg'

export type Actor = { id: string, role: 'customer' | 'restaurant' | 'rider' | 'admin' }

export class ApiError extends Error {
  statusCode: number
  code: string
  constructor(status: number, code: string, message: string) {
    super(message)
    this.statusCode = status
    this.code = code
  }
}

export function auth(pool: Pool) {
  const key = Buffer.from(process.env.JWT_SECRET ?? '')
  if (key.length < 32) throw new Error('Set JWT_SECRET to at least 32 random bytes')
  const issuer = process.env.JWT_ISSUER || 'tomato-live'
  const audience = process.env.JWT_AUDIENCE || 'tomato-api'

  function sign(actor: Actor) {
    return new SignJWT({ role: actor.role })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setIssuer(issuer).setAudience(audience).setSubject(actor.id)
      .setJti(randomUUID()).setIssuedAt().setExpirationTime('2h').sign(key)
  }

  const verified = new WeakMap<FastifyRequest,{actor:Actor,expiresAt:number}>()
  async function session(request: FastifyRequest) {
    const cached = verified.get(request)
    if (cached) return cached
    const token = /^Bearer ([^ ]+)$/i.exec(request.headers.authorization ?? '')?.[1]
    const denied = new ApiError(401, 'UNAUTHORIZED', 'Valid bearer token required')
    if (!token) throw denied
    const { payload } = await jwtVerify(token, key, {
      algorithms: ['HS256'], issuer, audience, typ: 'JWT',
      requiredClaims: ['exp', 'sub', 'role']
    }).catch(error => {
      if (error instanceof errors.JOSEError) throw denied
      throw error
    })
    if (!payload.sub || !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(payload.sub)
      || typeof payload.role !== 'string') throw denied
    const { rows } = await pool.query<Actor>(
      'SELECT id, role FROM actors WHERE id=$1 AND role=$2 AND enabled', [payload.sub, payload.role])
    if (!rows[0]) throw denied
    const result = { actor: rows[0], expiresAt: payload.exp! * 1000 }
    verified.set(request,result)
    return result
  }
  async function authenticate(request: FastifyRequest) {
    return (await session(request)).actor
  }
  return { sign, authenticate, session }
}

export function requireRole(actor: Actor, role: Actor['role']) {
  if (actor.role !== role) throw new ApiError(403, 'FORBIDDEN', 'Role not permitted')
}

export function requireOwner(actor: Actor, ownerId: string) {
  if (actor.id !== ownerId) throw new ApiError(404, 'NOT_FOUND', 'Resource not found')
}
