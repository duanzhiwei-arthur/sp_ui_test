import { expect, type Page, type TestInfo } from '@playwright/test';
import type { CanvasAssignment } from './canvas-assignment.js';
import { assertSiteAccess } from '../pages/site-access.js';

export async function assertV4Assignment(page: Page, info: TestInfo, assignment: CanvasAssignment) {
  const expected = assignment.variant === 'treatment';
  const read = () => page.evaluate(() => {
    const w = window as unknown as {
      __jjbCanvasV4Enabled?: boolean;
      zlog?: { recordExperimentGroup?(): number[] };
      statsigClient?: {
        getContext(): { stableID?: string };
        getExperiment(name: string): { get(key: string, fallback: unknown): unknown; details?: { reason?: string } };
      };
    };
    const exp = w.statsigClient?.getExperiment('canvas_v4_130');
    const root = document.getElementById('jjb-create-canvas');
    return {
      // tracking-runtime.js only writes when both a valid key and group are supplied.
      groups: w.zlog?.recordExperimentGroup?.()?.filter(id => [130, 131, 132].includes(id)) ?? [],
      stableId: w.statsigClient?.getContext().stableID ?? null,
      enable: exp?.get('enable', null) ?? null,
      reason: exp?.details?.reason ?? '',
      selectedV4: w.__jjbCanvasV4Enabled ?? null,
      mountedV4: root?.dataset.jjbCreateMountStatus === 'mounted' ? root.classList.contains('jjb-v4-mount') : null,
      override: localStorage.getItem('_statsig_override') !== null,
    };
  });
  let actual: Awaited<ReturnType<typeof read>> | undefined;
  let observed = '未确认';
  try {
    await expect.poll(async () => {
      await assertSiteAccess(page, true);
      actual = await read();
      const { groups, mountedV4 } = actual;
      observed = groups.length === 1 ? String(groups[0]) : '未确认';
      // The page has committed its assignment. Do not wait for a different group or reload.
      return observed === '132' || (mountedV4 !== null && groups.length > 0);
    }, { timeout: 45_000, message: '核对画板 4.0 的真实 SDK 分组与已挂载画板' }).toBe(true);
    expect(observed).toBe(expected ? '131' : '130');
    expect(actual).toMatchObject({ stableId: assignment.stableId, enable: expected, selectedV4: expected,
      mountedV4: expected, override: false });
    expect(actual?.reason).toBeTruthy();
    expect(actual?.reason).not.toMatch(/NoValues|Uninitialized|Unrecognized|error|override/i);
  } catch (error) {
    if (/\[SITE_/.test(String(error))) throw error;
    throw new Error(`[EXPERIMENT_ASSIGNMENT] canvas_v4_130 预期 ${expected ? 131 : 130}，检测到 ${observed}，身份或画板不符，停止业务操作`, { cause: error });
  } finally {
    const type = 'canvas_v4_group';
    info.annotations.push({ type, description: observed });
    await info.attach('canvas-assignment', { contentType: 'application/json',
      body: JSON.stringify({ expected: assignment, actual, observed, at: new Date().toISOString() }) });
  }
}
