import { describe, expect, it } from 'vitest'
import { pathOf, threadIdOf } from '@/app/routes'

describe('routes', () => {
  it('the URL names the conversation, and / is a new chat', () => {
    expect(threadIdOf('/c/ses_b000000000001')).toBe('ses_b000000000001')
    expect(threadIdOf('/')).toBeUndefined()
    expect(threadIdOf('/profile')).toBeUndefined()
    expect(threadIdOf('/c/')).toBeUndefined()
    expect(threadIdOf('/c/a/b')).toBeUndefined()
    expect(threadIdOf('/c/%E0%A4%A')).toBeUndefined()
    expect(pathOf('ses_b000000000001')).toBe('/c/ses_b000000000001')
    expect(pathOf(undefined)).toBe('/')
    expect(threadIdOf(pathOf('ses_a/b?c'))).toBe('ses_a/b?c')
  })
})
