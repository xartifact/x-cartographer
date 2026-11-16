// @vitest-environment jsdom
/**
 * 产品族范围条的行为测试（P2 / US-479 AC5）。
 *
 * 断言的是用户可见后果：族 tabs 的计数与过滤结果、归档族仍可筛选、
 * 未归族是合法分类、生态角色分布稳定。
 */
import { describe, expect, it } from 'vitest';
import {
  ALL_FAMILIES,
  NO_FAMILY,
  buildFamilyTabs,
  filterByFamily,
  formatChangedAt,
  latestChange,
  roleDistribution,
} from '../family-scope-bar';
import type { ProductFamily } from '../../lib/model';

function family(overrides: Partial<ProductFamily> = {}): ProductFamily {
  return {
    id: 'FAM-001',
    workspaceId: 'WS-001',
    name: 'X-Artifact 生态',
    note: '',
    status: 'active',
    archivedAt: null,
    productCount: 0,
    createdAt: '',
    updatedAt: '',
    ...overrides,
  };
}

describe('buildFamilyTabs', () => {
  it('「全部」在首位，未归族只在有未归产品时出现', () => {
    const tabs = buildFamilyTabs([family()], [{ familyId: 'FAM-001' }]);
    expect(tabs[0]).toMatchObject({ id: ALL_FAMILIES, label: '全部', count: 1 });
    expect(tabs.some((tab) => tab.id === NO_FAMILY)).toBe(false);
    expect(tabs).toHaveLength(2);
  });

  it('未归族产品计入「未归族」tab，未归族是合法状态', () => {
    const tabs = buildFamilyTabs([family()], [{ familyId: null }, { familyId: 'FAM-001' }]);
    expect(tabs.find((tab) => tab.id === NO_FAMILY)).toMatchObject({ count: 1 });
    expect(tabs[0].count).toBe(2);
  });

  it('归档族仍出现在 tabs 并标记 archived（否则成员产品只能在「全部」里找）', () => {
    const tabs = buildFamilyTabs(
      [family({ status: 'archived', archivedAt: '2026-11-01T00:00:00.000Z' })],
      [{ familyId: 'FAM-001' }],
    );
    const archivedTab = tabs.find((tab) => tab.id === 'FAM-001');
    expect(archivedTab?.archived).toBe(true);
    expect(archivedTab?.count).toBe(1);
  });

  it('空族也出现在 tabs（新建后还没成员时仍可管理/筛选）', () => {
    const tabs = buildFamilyTabs([family({ id: 'FAM-002', name: '空族', productCount: 0 })], []);
    expect(tabs.find((tab) => tab.id === 'FAM-002')?.count).toBe(0);
  });

  it('产品引用了清单里没有的族（旧数据）时补一个占位 tab，不静默丢产品', () => {
    const tabs = buildFamilyTabs([], [{ familyId: 'FAM-LEGACY' }]);
    expect(tabs.find((tab) => tab.id === 'FAM-LEGACY')?.count).toBe(1);
  });
});

describe('filterByFamily', () => {
  const rows = [
    { id: 'P1', familyId: 'FAM-001' },
    { id: 'P2', familyId: null },
    { id: 'P3', familyId: 'FAM-002' },
  ];

  it('全部 / 指定族 / 未归族三种筛选互斥且完整', () => {
    expect(filterByFamily(rows, ALL_FAMILIES).map((r) => r.id)).toEqual(['P1', 'P2', 'P3']);
    expect(filterByFamily(rows, 'FAM-001').map((r) => r.id)).toEqual(['P1']);
    expect(filterByFamily(rows, NO_FAMILY).map((r) => r.id)).toEqual(['P2']);
  });

  it('未知族返回空（不会退化成全部）', () => {
    expect(filterByFamily(rows, 'FAM-UNKNOWN')).toEqual([]);
  });
});

describe('roleDistribution', () => {
  it('按出现次数降序，同频按名称排序（顺序稳定）', () => {
    const roles = roleDistribution([
      { roles: ['分析', '采集'] },
      { roles: ['分析'] },
      { roles: ['基础设施'] },
      { roles: ['采集'] },
    ]);
    expect(roles).toEqual([
      { role: '分析', count: 2 },
      { role: '采集', count: 2 },
      { role: '基础设施', count: 1 },
    ]);
  });

  it('无标签不产生条目（未标注由表格单元格表达，不占概览）', () => {
    expect(roleDistribution([{ roles: [] }, { roles: [] }])).toEqual([]);
  });
});

describe('最近变更（spec §5.2）', () => {
  it('族选择取族自身 updated_at，成员时间不覆盖它', () => {
    const iso = latestChange({
      familyUpdatedAt: '2026-11-05T10:00:00.000Z',
      productUpdatedAts: ['2026-11-09T10:00:00.000Z'],
    });
    expect(iso).toBe('2026-11-09T10:00:00.000Z');
  });

  it('未归族/全部没有族时间时取成员最大值', () => {
    expect(
      latestChange({ productUpdatedAts: ['2026-11-01T00:00:00.000Z', '2026-11-08T00:00:00.000Z'] }),
    ).toBe('2026-11-08T00:00:00.000Z');
  });

  it('没有可信时间返回 null（不造日期）', () => {
    expect(latestChange({ productUpdatedAts: [] })).toBeNull();
    expect(latestChange({ productUpdatedAts: ['not-a-date'] })).toBeNull();
    expect(latestChange({ familyUpdatedAt: null })).toBeNull();
  });

  it('相对时间按跨度切换单位，未来时间不显示', () => {
    const now = Date.parse('2026-11-09T12:00:00.000Z');
    expect(formatChangedAt('2026-11-09T11:59:40.000Z', now)).toBe('刚刚');
    expect(formatChangedAt('2026-11-09T11:30:00.000Z', now)).toBe('30 分钟前');
    expect(formatChangedAt('2026-11-09T06:00:00.000Z', now)).toBe('6 小时前');
    expect(formatChangedAt('2026-11-06T12:00:00.000Z', now)).toBe('3 天前');
    expect(formatChangedAt('2026-10-01T12:00:00.000Z', now)).toBe('2026-10-01');
    expect(formatChangedAt('2026-11-10T12:00:00.000Z', now)).toBeNull();
    expect(formatChangedAt(null, now)).toBeNull();
  });
});
