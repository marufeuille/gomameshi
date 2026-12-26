import { describe, expect, it } from "vitest";
import {
  CATALOG_DISTRIBUTION_DATA_BASIS,
  CATALOG_FOOD_GROUPS,
  catalogFoodDataBasis,
  catalogFoodGroup,
  hasMixedIngredientAndDistributionCandidates,
  isCatalogIngredientGroup,
  RESOLVE_FOODS_AMBIGUITY_MESSAGE,
} from "../server/src/catalog";

describe("catalogFoodGroup", () => {
  it("returns correct group code and name for all 18 food groups (01-18 boundaries)", () => {
    const expectedGroups: Record<string, string> = {
      "01": "穀類",
      "02": "いも及びでん粉類",
      "03": "砂糖及び甘味類",
      "04": "豆類",
      "05": "種実類",
      "06": "野菜類",
      "07": "果実類",
      "08": "きのこ類",
      "09": "藻類",
      "10": "魚介類",
      "11": "肉類",
      "12": "卵類",
      "13": "乳類",
      "14": "油脂類",
      "15": "菓子類",
      "16": "し好飲料類",
      "17": "調味料及び香辛料類",
      "18": "調理済み流通食品類",
    };

    expect(CATALOG_FOOD_GROUPS).toEqual(expectedGroups);

    for (let i = 1; i <= 18; i++) {
      const code = String(i).padStart(2, "0");
      const tableNo = `${code}001`;
      const group = catalogFoodGroup({ tableNo });
      expect(group).toEqual({ code, name: expectedGroups[code]! });
    }
  });

  it("returns null for out-of-range group numbers", () => {
    expect(catalogFoodGroup({ tableNo: "00001" })).toBeNull();
    expect(catalogFoodGroup({ tableNo: "19001" })).toBeNull();
    expect(catalogFoodGroup({ tableNo: "20001" })).toBeNull();
    expect(catalogFoodGroup({ tableNo: "99999" })).toBeNull();
  });

  it("returns null for invalid or malformed tableNo", () => {
    expect(catalogFoodGroup(null)).toBeNull();
    expect(catalogFoodGroup(undefined)).toBeNull();
    expect(catalogFoodGroup({ tableNo: null })).toBeNull();
    expect(catalogFoodGroup({ tableNo: "" })).toBeNull();
    expect(catalogFoodGroup({ tableNo: "1234" })).toBeNull();
    expect(catalogFoodGroup({ tableNo: "123456" })).toBeNull();
    expect(catalogFoodGroup({ tableNo: "11a89" })).toBeNull();
    expect(catalogFoodGroup({ tableNo: "abcde" })).toBeNull();
    expect(catalogFoodGroup({ tableNo: " 11289" })).toBeNull();
    expect(catalogFoodGroup({ tableNo: "11289 " })).toBeNull();
  });

  it("returns null for user-registered foods (id <= 999999)", () => {
    // Even if tableNo is provided on a user-registered food, it should return null
    expect(catalogFoodGroup({ id: 1, tableNo: "11289" })).toBeNull();
    expect(catalogFoodGroup({ id: 500000, tableNo: "01088" })).toBeNull();
    expect(catalogFoodGroup({ id: 999999, tableNo: "18054" })).toBeNull();
  });

  it("resolves catalog food by ID lookup when tableNo is omitted", () => {
    // 1011289 -> tableNo 11289 (肉類)
    expect(catalogFoodGroup({ id: 1011289 })).toEqual({ code: "11", name: "肉類" });
    // 1018054 -> tableNo 18054 (調理済み流通食品類)
    expect(catalogFoodGroup({ id: 1018054 })).toEqual({ code: "18", name: "調理済み流通食品類" });
    // Unknown catalog id
    expect(catalogFoodGroup({ id: 1999999 })).toBeNull();
  });
});

describe("catalogFoodDataBasis", () => {
  it("returns 流通品 only for group 18 (調理済み流通食品類)", () => {
    expect(CATALOG_DISTRIBUTION_DATA_BASIS).toBe("流通品");
    expect(catalogFoodDataBasis({ tableNo: "18054" })).toBe("流通品");
    expect(catalogFoodDataBasis({ id: 1018054 })).toBe("流通品");

    // Group 11 (肉類) or other groups should return null
    expect(catalogFoodDataBasis({ tableNo: "11289" })).toBeNull();
    expect(catalogFoodDataBasis({ id: 1011289 })).toBeNull();
    expect(catalogFoodDataBasis({ tableNo: "01088" })).toBeNull();

    // User-registered food
    expect(catalogFoodDataBasis({ id: 1, tableNo: "18054" })).toBeNull();

    // Invalid tableNo
    expect(catalogFoodDataBasis({ tableNo: "invalid" })).toBeNull();
    expect(catalogFoodDataBasis(null)).toBeNull();
  });
});

describe("isCatalogIngredientGroup", () => {
  it("returns true for groups 01-14 and 17, and false for 15, 16, 18 or null", () => {
    // 01 to 14
    for (let i = 1; i <= 14; i++) {
      const code = String(i).padStart(2, "0");
      expect(isCatalogIngredientGroup({ code, name: CATALOG_FOOD_GROUPS[code]! })).toBe(true);
    }
    // 17
    expect(isCatalogIngredientGroup({ code: "17", name: "調味料及び香辛料類" })).toBe(true);

    // 15 (菓子類), 16 (し好飲料類), 18 (調理済み流通食品類)
    expect(isCatalogIngredientGroup({ code: "15", name: "菓子類" })).toBe(false);
    expect(isCatalogIngredientGroup({ code: "16", name: "し好飲料類" })).toBe(false);
    expect(isCatalogIngredientGroup({ code: "18", name: "調理済み流通食品類" })).toBe(false);

    expect(isCatalogIngredientGroup(null)).toBe(false);
    expect(isCatalogIngredientGroup(undefined)).toBe(false);
  });
});

describe("hasMixedIngredientAndDistributionCandidates", () => {
  it("returns true when candidates contain both ingredient group (01-14, 17) and group 18", () => {
    expect(
      hasMixedIngredientAndDistributionCandidates([
        { tableNo: "11289" }, // group 11
        { tableNo: "18054" }, // group 18
      ]),
    ).toBe(true);

    // By ID
    expect(
      hasMixedIngredientAndDistributionCandidates([
        { id: 1011289 }, // group 11
        { id: 1018054 }, // group 18
      ]),
    ).toBe(true);
  });

  it("returns false when candidates contain only ingredient foods or only distribution foods", () => {
    // Only ingredient foods (01-14, 17)
    expect(
      hasMixedIngredientAndDistributionCandidates([
        { tableNo: "01088" }, // group 01
        { tableNo: "11289" }, // group 11
        { tableNo: "17019" }, // group 17
      ]),
    ).toBe(false);

    // Only group 18 foods
    expect(
      hasMixedIngredientAndDistributionCandidates([
        { tableNo: "18054" },
        { id: 1018054 },
      ]),
    ).toBe(false);
  });

  it("returns false for user-registered foods, non-ingredient catalog groups, or empty list", () => {
    // User foods only
    expect(
      hasMixedIngredientAndDistributionCandidates([
        { id: 100 },
        { id: 200, tableNo: "18054" }, // user food with tableNo ignored
      ]),
    ).toBe(false);

    // User food + group 18 (no ingredient food)
    expect(
      hasMixedIngredientAndDistributionCandidates([
        { id: 100 },
        { tableNo: "18054" },
      ]),
    ).toBe(false);

    // User food + ingredient food (no group 18)
    expect(
      hasMixedIngredientAndDistributionCandidates([
        { id: 100 },
        { tableNo: "11289" },
      ]),
    ).toBe(false);

    // Groups 15 / 16 + group 18 (not 01-14 or 17)
    expect(
      hasMixedIngredientAndDistributionCandidates([
        { tableNo: "15001" },
        { tableNo: "18054" },
      ]),
    ).toBe(false);

    // Empty list
    expect(hasMixedIngredientAndDistributionCandidates([])).toBe(false);
  });

  it("exports the expected ambiguity prompt message", () => {
    expect(RESOLVE_FOODS_AMBIGUITY_MESSAGE).toBe(
      "同じ料理名で食品群の違う候補があります。手作りか惣菜・外食か（揚げ物なら皮の有無も）を本人に確かめてから選ぶ。手作りなら成分表の調理済み食材か dish 分解、惣菜・外食なら 18 群か create_food。",
    );
  });
});
