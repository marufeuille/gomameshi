import { describe, expect, it } from "vitest";
import {
  CATALOG_DISTRIBUTION_DATA_BASIS,
  CATALOG_FOOD_GROUPS,
  catalogFoodDataBasis,
  catalogFoodGroup,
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
