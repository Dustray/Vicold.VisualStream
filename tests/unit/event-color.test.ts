import { describe, expect, it } from 'vitest'
import { eventColor, isGapEvent, isWaitEvent } from '../../src/core/time'

describe('operator colors', () => {
  it.each([
    ['TASK_RMS_NORM_0', 'TASK_RMS_NORM_128'],
    ['TASK_GEMM_12_3', 'TASK_GEMM_8_147'],
    ['TASK_COPY 10', 'TASK_COPY'],
    ['TASK_ATTENTION(12, 27)', 'TASK_ATTENTION(5, 3)'],
    ['TASK_GEMM_0x000ab', 'TASK_GEMM_0x013ab'],
  ])('ignores instance numbers in %s and %s', (first, second) => {
    expect(eventColor(first)).toBe(eventColor(second))
  })

  it('keeps operator types distinct and handles unnamed events', () => {
    const colors = new Set(['TASK_RMS_NORM_1', 'TASK_GEMM_1', 'TASK_COPY_1', 'TASK_ATTENTION_1'].map(eventColor))
    expect(colors.size).toBeGreaterThan(1)
    expect(eventColor('')).toMatch(/^#[\da-f]{6}$/)
  })

  it('renders barrier waits (kernel-internal grid_sync) in the semantic wait color', () => {
    expect(isWaitEvent('wait mix.down')).toBe(true)
    expect(isWaitEvent('wait tp.reduce')).toBe(true)
    expect(isWaitEvent('wait_attn.reduce')).toBe(true)
    expect(isWaitEvent('validate')).toBe(false)
    expect(eventColor('wait mix.down')).toBe(eventColor('wait attn.reduce'))
    expect(eventColor('wait mix.down')).not.toBe(eventColor('mix.down'))
  })

  it('renders inter-launch gaps in the semantic gap color, distinct from waits', () => {
    expect(isGapEvent('gap entry -> gdn')).toBe(true)
    expect(isGapEvent('gap post -> qsa')).toBe(true)
    expect(isGapEvent('agp x')).toBe(false)
    expect(eventColor('gap entry -> gdn')).toBe(eventColor('gap post -> qsa'))
    expect(eventColor('gap entry -> gdn')).not.toBe(eventColor('wait mix.down'))
  })
})
