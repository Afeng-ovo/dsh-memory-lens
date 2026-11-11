// 记忆目录（注入的第五段）与两处钉住/整理修复的回归自检。
//
// 【目录要解决的是什么】
// 注入只放得下十几条。模型看不到的那些，它并不知道存在 —— 于是会真心以为自己
// 只记得这么点，用户一问就答「我们没聊过这个」。四层注入再精确也治不了这个病：
// 它优化的是「哪十几条进上下文」，而病根是「模型不知道还有别的」。
// 目录补的就是这一段：库里共多少条、没进来的涉及哪些话题、聊到该先 recall。
//
// 【为什么每条断言都写清楚它在防哪种退化】
// 这几条没有一条是「跑起来就行」。它们分别对着五种真实会发生的坏结果：
//   ① 目录压根不生成 —— 功能没接上，或者字数算成 0 直接消失
//   ② 目录把正文预算吃掉了 —— 那等于用一整条记忆换一句索引，比不做还糟
//   ③ 同一份库两次渲染出不同字符串 —— 注入块位于系统提示最前面，
//      内容每轮乱变会把整段 prompt 前缀缓存作废（省下的记忆，账单上还回去）
//   ④ 超预算不截断 —— 用户配 240 字却注入 800 字，配置形同虚设
//   ⑤ 钉住顺手改了 updatedAt —— 近期层插队 + 白送一次续命（见文件末尾那组）
import assert from 'node:assert/strict';

const {
  buildMemoryCatalog,
  selectLayeredMemories,
  pinLongMemory,
  unpinLongMemory,
  memoryStrength,
  longMemoryFalloutDays,
  organizeLongMemories,
  upsertLongMemory,
  DEFAULT_HALF_LIFE_DAYS
} = await import('../lib/core/long-memory.js');

const now = Date.now();
const DAY = 86400000;

/** 造一条最小可用的记忆。默认「刚刚写下的、生效中的事实」。 */
function mk(id, text, tags = [], extra = {}) {
  return {
    id,
    kind: 'fact',
    text,
    tags,
    weight: 3,
    status: 'active',
    createdAt: now,
    updatedAt: now,
    ...extra
  };
}

// ── 1. 目录该有的信息一个都不能少 ────────────────────────────────────────
const hidden = [
  mk('a', '阿风在准备考研', ['考研', '学业']),
  mk('b', '考研的目标是计算机', ['考研']),
  mk('c', '喜欢喝冰美式', ['偏好']),
  mk('d', '生日在十月', ['生日'])
];

const cat = buildMemoryCatalog(hidden, { maxChars: 240, injectedCount: 12, total: 16 });
assert.ok(cat.text.length > 0, '库里有没注入的条目，目录就必须生成文本');
assert.ok(cat.text.includes('16'), `标题要报出库的总条数，实际：${cat.text}`);
assert.ok(cat.text.includes('4'), `要报出本轮没进来的条数，实际：${cat.text}`);
assert.ok(cat.text.includes('考研(2)'), `标签必须带出现次数，实际：${cat.text}`);
assert.ok(cat.text.includes('recall'), '必须明确写出「去用 recall 查」——目录只让模型知道自己有货，这句话才是让它去取货的手');
assert.equal(cat.hidden, 4, 'hidden 要如实等于传进来的隐藏条目数');
assert.equal(cat.total, 16);
assert.equal(cat.chars, cat.text.length, 'chars 必须等于文本真实长度，面板和预算都读它');

// ── 2. 任何预算下都不许超字（预算就是承诺）────────────────────────────────
for (const maxChars of [1, 20, 40, 80, 120, 240, 1000]) {
  const c = buildMemoryCatalog(hidden, { maxChars, injectedCount: 12, total: 16 });
  assert.ok(
    c.text.length <= maxChars,
    `maxChars=${maxChars} 时渲染出 ${c.text.length} 字，超预算了`
  );
}
assert.equal(buildMemoryCatalog(hidden, { maxChars: 0 }).text, '', 'maxChars=0 必须彻底关掉目录');
assert.equal(buildMemoryCatalog([], { maxChars: 240 }).text, '', '没有隐藏条目时不该有目录——全装下了就没有索引存在的理由');

// ── 3. 同样的库必须渲染出逐字相同的字符串 ──────────────────────────────────
// 注入块在 systemPrompt 里 order=950，属于最前面那一段。它每轮变一次，
// 前缀缓存就整段失效 —— 省下的 token 会从账单里还回去。所以排序必须完全确定，
// 不能受 Map 插入顺序、也不能受传入列表顺序影响。
const again = buildMemoryCatalog(hidden, { maxChars: 240, injectedCount: 12, total: 16 });
assert.equal(again.text, cat.text, '同一份输入两次渲染必须逐字相同');
const shuffled = [hidden[2], hidden[0], hidden[3], hidden[1]];
assert.equal(
  buildMemoryCatalog(shuffled, { maxChars: 240, injectedCount: 12, total: 16 }).text,
  cat.text,
  '打乱输入顺序也必须渲染出同样的字符串'
);

// ── 4. 一条标签都没有的库，仍要说清「还有多少条」───────────────────────────
// 从别处导入的、或者当初记得很随意的库，标签可能是空的。这时如果目录整段消失，
// 模型又回到「我以为我就记得这些」——那正是要做目录的原因。
const untagged = [mk('x', '一件事'), mk('y', '另一件事')];
const untaggedCat = buildMemoryCatalog(untagged, { maxChars: 240, injectedCount: 0, total: 2 });
assert.ok(untaggedCat.text.length > 0, '没有标签时也必须生成目录');
assert.ok(untaggedCat.text.includes('2'), `没有标签时仍要报出条数，实际：${untaggedCat.text}`);

// ── 5. 目录不许抢正文的条数和字数（这是整个设计的底线）────────────────────
// 造一份装不下的库：20 条，limit 只有 12。
const many = [];
for (let i = 0; i < 20; i += 1) {
  many.push(mk(`m${i}`, `第 ${i} 件事的正文内容`, [`标签${i % 4}`], {
    createdAt: now - i * 60_000,
    updatedAt: now - i * 60_000
  }));
}
const base = { maxChars: 2000, limit: 12, now, recentDays: 3, rotateSlots: 2 };
const off = selectLayeredMemories(many, '', { ...base, catalogChars: 0 });
const on = selectLayeredMemories(many, '', { ...base, catalogChars: 240 });

assert.equal(off.catalog.text, '', 'catalogChars=0 是合法配置：彻底关掉目录');
assert.ok(on.catalog.text.length > 0, 'catalogChars=240 时目录必须真的生成');
assert.ok(on.catalog.text.length <= 240, '目录不许超过它自己的额度');

assert.equal(
  on.picked.length,
  off.picked.length,
  `加目录之后正文少装了 ${off.picked.length - on.picked.length} 条 —— 目录不许占条数名额`
);
assert.equal(on.chars, off.chars, '加目录不许改变正文字数——两笔预算是分开的');
assert.equal(on.budget, off.budget, '正文预算本身就是 injectMaxChars，不受目录影响');
assert.ok(on.catalog.hidden > 0, '库比 limit 大时，目录要如实报告「还有多少条没进来」');

// ── 6. 目录只指「没进来的」，不重复列已经进了正文的 ────────────────────────
// 已经进了正文的条目，模型正看着它，再在目录里列一遍纯属浪费字数。
const pinnedOnly = mk('p1', '这条每轮都在正文里', ['只属于正文的标签'], { pinned: true, weight: 5 });
const rest = [];
for (let i = 0; i < 12; i += 1) {
  rest.push(mk(`r${i}`, `排在后面的记忆 ${i}`, ['队尾标签'], { createdAt: now - i * 60_000 }));
}
const split = selectLayeredMemories([pinnedOnly, ...rest], '', {
  ...base,
  limit: 3,
  catalogChars: 240
});
assert.ok(split.picked.some((m) => m.id === 'p1'), '被钉住的那条必须进正文');
assert.ok(
  !split.catalog.text.includes('只属于正文的标签'),
  `已经在正文里的条目标签不该出现在目录里，实际：${split.catalog.text}`
);
assert.ok(
  split.catalog.text.includes('队尾标签'),
  `没进来的那批标签必须出现在目录里，实际：${split.catalog.text}`
);

// ── 7. 钉住不许动 updatedAt（回归：它曾经是个真 bug）──────────────────────
//
// 旧实现里 `pinLongMemory` 会写 `target.updatedAt = now`，后果有两个，
// 而且都不是用户点 📌 时想要的那个意思：
//   · updatedAt 喂着近期层的 stampOf —— 钉一条三个月前的旧事，等于把它伪装成
//     「最近更新过」，直接插队进近期层，挤掉刚发生的真事；
//   · updatedAt 同时是 memoryStrength 的时间基准（lastUsedAt || updatedAt || createdAt）——
//     面板上白送一次「续命」，强度回升、剩余天数变长，而用户只是点了个钉。
// 钉住的语义是「每轮必进」，不是「重新活过来」。
const old = mk('old', '三个月前的一件旧事', ['旧'], {
  createdAt: now - 90 * DAY,
  updatedAt: now - 90 * DAY,
  lastUsedAt: null
});
const beforeUpdatedAt = old.updatedAt;
const beforeStrength = memoryStrength(old, now, DEFAULT_HALF_LIFE_DAYS);
const beforeFallout = longMemoryFalloutDays(old, now, DEFAULT_HALF_LIFE_DAYS, 0.6);

pinLongMemory([old], { id: 'old', now });
assert.equal(old.pinned, true, '钉住本身要生效');
assert.equal(
  old.updatedAt,
  beforeUpdatedAt,
  '钉住不许改 updatedAt —— 改了会插队进近期层，还会在面板上白送一次续命'
);
assert.equal(
  memoryStrength(old, now, DEFAULT_HALF_LIFE_DAYS),
  beforeStrength,
  '钉住前后强度必须一模一样（这正是 README 里那句承诺）'
);
assert.equal(
  longMemoryFalloutDays(old, now, DEFAULT_HALF_LIFE_DAYS, 0.6),
  beforeFallout,
  '钉住前后「还有几天淡忘」必须一模一样'
);

unpinLongMemory([old], { id: 'old', now });
assert.equal(old.pinned, false, '取消钉住要生效');
assert.equal(
  old.updatedAt,
  beforeUpdatedAt,
  '取消钉住同样不许改 updatedAt —— 否则「钉一下再取消」就是一个不写盘的续命后门'
);

// ── 8. 钉住的两条自动下架路径都要豁免（衰减 + 容量）──────────────────────
//
// 这两条路径是分开写的，历史上只修了其中一条：
//   · organizeLongMemories 的衰减归档豁免了 pinned（05b681a 补的）；
//   · enforceCap 的容量淘汰**没有**，于是库写满时，一条 weight 偏低或很久没被
//     用过的钉住记忆会被当成「最不重要的那条」沉下去。
// 后果和衰减那条一样：面板上 📌 还在，注入里却没有了 —— 「看着有、其实没了」。
{
  // 衰减路径：一条早该被归档的钉住条目
  const decayed = mk('d1', '钉住的旧承诺', ['约定'], {
    createdAt: now - 400 * DAY,
    updatedAt: now - 400 * DAY,
    weight: 1,
    kind: 'event'
  });
  pinLongMemory([decayed], { id: 'd1', now });
  const decayedList = [decayed];
  const org = organizeLongMemories(decayedList, { now });
  assert.equal(org.archived, 0, '钉住的条目不该被衰减归档');
  assert.equal(decayedList[0].status, 'active', '钉住的条目衰减后仍然是 active');

  // 容量路径：maxEntries 卡到 2，塞 4 条 active，其中一条是钉住且最弱。
  // 如果 enforceCap 不认 pinned，它会第一个被沉掉（weight 1、lastUsedAt 最旧）。
  const pinnedWeak = mk('p1', '钉住但很弱的一条', ['约定'], {
    createdAt: now - 900 * DAY,
    updatedAt: now - 900 * DAY,
    lastUsedAt: 0,
    weight: 1
  });
  pinLongMemory([pinnedWeak], { id: 'p1', now });
  const capList = [pinnedWeak];
  for (let i = 0; i < 3; i += 1) {
    capList.push(mk(`c${i}`, `普通记忆 ${i}`, ['普通'], { weight: 4, lastUsedAt: now }));
  }
  // 用 upsert 触发 enforceCap（它是唯一会调容量淘汰的入口）
  upsertLongMemory(capList, { text: '再写一条新记忆把容量顶爆', kind: 'fact' }, {
    maxEntries: 2,
    now
  });
  assert.equal(
    pinnedWeak.status,
    'active',
    `容量满时钉住的条目被下沉了（archiveReason=${pinnedWeak.archiveReason}）—— 钉住不该被当成「最不重要的那条」`
  );
  assert.ok(
    capList.filter((m) => m.status === 'active').length <= 3,
    '容量淘汰仍然要工作，只是绕开钉住的那条'
  );
}

console.log('inject-catalog: 全部通过（目录生成/字数上限/确定性/不占预算/钉住时间戳）');
