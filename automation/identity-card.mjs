const identityKeys = ['sdk_anonymous_id', 'sdk_id_v2'];

export function collectIdentitySetup(tests = []) {
  return Object.fromEntries(identityKeys.map(key => [key, tests.length > 0 && tests.every(test =>
    (test.annotations ?? []).some(annotation => annotation.type === key && annotation.description === 'test')
  )]));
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
  const section = { tag: 'markdown', content: lines.join('\n') };
  if (card.body?.elements) return { ...card, body: { ...card.body, elements: [...card.body.elements, section] } };
  return { ...card, elements: [...(card.elements ?? []), section] };
}
