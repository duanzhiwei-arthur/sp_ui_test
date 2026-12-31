const identityKeys = ['sdk_anonymous_id', 'sdk_id_v2'];

export function collectIdentitySetup(tests = []) {
  return Object.fromEntries(identityKeys.map(key => [key, tests.length > 0 && tests.every(test =>
    (test.annotations ?? []).some(annotation => annotation.type === key && annotation.description === 'test')
  )]));
}

export function collectCanvasGroup(tests = []) {
  const observations = tests.flatMap(test => test.annotations ?? [])
    .filter(a => a.type === 'canvas_v4_group')
    .map(a => ['130', '131', '132'].includes(a.description) ? a.description : '未确认');
  return [...new Set(observations)].join(' → ') || undefined;
}

export function withIdentitySetup(card, summary = {}) {
  if (!card) return card;
  const cases = summary.caseResults ?? [];
  const reviews = summary.recheck?.cases ?? [];
  const lines = ['**测试身份初始化配置**', ...identityKeys.map(key => {
    const count = cases.filter(row => row.identitySetup?.[key] === true).length;
    const reviewCount = reviews.filter(row => row.secondIdentitySetup?.[key] === true).length;
    return `\`${key}=test\`\n首次已登记 ${count}/${cases.length} 条${reviews.length ? `，复核已登记 ${reviewCount}/${reviews.length} 条` : ''}`;
  }), '来源为 Playwright 用例初始化记录。'];
  const groups = cases.flatMap(row => {
    const review = reviews.find(r => r.title === row.title);
    const id = row.title?.match(/^(?:EXP-)?TC-\d+/)?.[0];
    if (!id || !(row.canvasGroup || review?.secondCanvasGroup)) return [];
    return [`${id} · 首次 ${row.canvasGroup ?? '未确认'}${review ? ` · 复核 ${review.secondCanvasGroup ?? '未确认'}` : ''}`];
  });
  if (groups.length) lines.push('**画板 4.0 实际分组**', '130 对照组 · 131 实验组 · 132 降级', ...groups);
  const section = { tag: 'markdown', content: lines.join('\n') };
  if (card.body?.elements) return { ...card, body: { ...card.body, elements: [...card.body.elements, section] } };
  return { ...card, elements: [...(card.elements ?? []), section] };
}
