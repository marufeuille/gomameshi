// Single source of truth for user-facing release notes.
//
// Add user-visible changes here in newest-first order in the same PR as the
// feature or fix (never internal refactors, environment-specific values, or
// operator/business details). After editing, run `bun run gen:changelog` so
// `CHANGELOG.md` stays in sync (`test/releaseNotes.test.ts` checks this).
//
// `id` uses `YYYY-MM-DD` (JST release date), or `YYYY-MM-DD-2`, `YYYY-MM-DD-3`,
// ... when multiple releases ship on the same day.

import { addDays, jstDay } from "./activity";
import { isValidIsoDay } from "./legalNotice";

export type ReleaseItemKind = "added" | "improved" | "fixed" | "changed";
export type ReleaseScope = "all" | "saas" | "selfhost";
export type ReleaseMode = "saas" | "selfhost";

export interface ReleaseItem {
  readonly kind: ReleaseItemKind;
  readonly text: string;
}

export interface ReleaseNote {
  /** Release identifier (`YYYY-MM-DD` or `YYYY-MM-DD-2`, ...), newest first. */
  readonly id: string;
  /** Short plain-text summary heading. */
  readonly title: string;
  /** One or more user-visible change items. */
  readonly items: readonly [ReleaseItem, ...ReleaseItem[]];
  /** Target deployment mode(s). */
  readonly scope: ReleaseScope;
  /** Whether AI clients should proactively mention this release via `get_profile`. */
  readonly announce: boolean;
}

export const RELEASE_ANNOUNCE_WINDOW_DAYS = 30;
export const FALLBACK_SERVER_VERSION = "0.0.0";

export const RELEASE_ITEM_KIND_LABELS: Record<ReleaseItemKind, string> = {
  added: "追加",
  improved: "改善",
  fixed: "修正",
  changed: "変更",
};

export const RELEASE_SCOPE_LABELS: Record<ReleaseScope, string> = {
  all: "共通",
  saas: "ホスティング版",
  selfhost: "セルフホスト",
};

export const RELEASE_NOTES: readonly ReleaseNote[] = [
  {
    id: "2026-12-26-8",
    title: "食事記録の修正・削除に理由を残せるようにし、監査ログの対象絞り込みを追加しました",
    scope: "all",
    announce: false,
    items: [
      {
        kind: "added",
        text: "update_meal_log および delete_meal_log の入力に任意の reason（修正・削除理由、200字以内）を追加し、監査ログに残せるようにしました。病名や健診結果・医師の指導内容は書き込めません。",
      },
      {
        kind: "improved",
        text: "list_audit_logs に targetType と targetId による絞り込みパラメータを追加し、特定の食事記録などの変更履歴を新しい順に取得できるようにしました。",
      },
    ],
  },
  {
    id: "2026-12-26-7",
    title: "食事記録の修正・削除結果に食事の合計と1日の累計・残りを追加しました",
    scope: "all",
    announce: false,
    items: [
      {
        kind: "improved",
        text: "update_meal_log および delete_meal_log の結果に、変更後の食事枠の合計（meal）とその日の累計・残り（day）を追加しました。日付を変更した場合は変更前の日の集計（previousDay）も返します。",
      },
    ],
  },
  {
    id: "2026-12-26-6",
    title: "食品検索の照合精度と汁物調味料の未申告時ガイダンスを改善しました",
    scope: "all",
    announce: false,
    items: [
      {
        kind: "fixed",
        text: "カッコ内の状態語・調理語（ゆで・皮なし・皮つき等）が単独の照合キーになって無関係な食品が返る不具合を修正しました。",
      },
      {
        kind: "improved",
        text: "search_foods・resolve_foods で、調理語や部位・「肉」を含む表記（例: 鶏むね肉（皮なし・焼き）・豚肉 もも・鶏むね肉 ゆで）でも該当候補や基本食材が見つかるように照合とフォールバックを改善しました。",
      },
      {
        kind: "improved",
        text: "log_meal の確認レスポンスおよびツール説明で、つゆ・調味料が未申告・不明な場合は推測で追加せず seasoningStatus: \"unknown\" を選ぶよう案内を明確化しました。",
      },
    ],
  },
  {
    id: "2026-12-26-5",
    title: "食品候補に手作りと流通品が並んだ場合の確認誘導を追加しました",
    scope: "all",
    announce: false,
    items: [
      {
        kind: "improved",
        text: "resolve_foods で手作り（成分表食材）と流通品（18群）の両方が候補に並んだ品目に確認を促す案内（ambiguity）を付与し、log_meal に手作り料理のレシピ化案内を追加しました。",
      },
    ],
  },
  {
    id: "2026-12-26-4",
    title: "食品の候補に八訂食品群と流通品の前提タグを追加しました",
    scope: "all",
    announce: false,
    items: [
      {
        kind: "improved",
        text: "resolve_foods・search_foods・get_foods で、成分表の食品に八訂の食品群（foodGroup: code と name）を返し、18群（調理済み流通食品類）には市販・業務用調理済み食品の値を示す前提タグ（dataBasis: \"流通品\"）を返すようにしました。また、resolve_foods の候補に成分表の食品番号（tableNo）を追加しました。",
      },
    ],
  },
  {
    id: "2026-12-26-3",
    title: "食品の表記ゆれと途中の状態語を挟む食品名の照合を改善しました",
    scope: "all",
    announce: false,
    items: [
      {
        kind: "improved",
        text: "「鶏から揚げ」「鶏もも唐揚げ」「鶏ももから揚げ」など、料理名・食材名の表記ゆれや成分表の名前の途中にある状態語（皮つき等）を挟む場合でも、成分表のから揚げ等の食品が候補に表示されるよう resolve_foods の照合を改善しました。",
      },
    ],
  },
  {
    id: "2026-12-26-2",
    title: "MCP の共通ルールに画像生成代用の禁止と根拠回答順を追加しました",
    scope: "all",
    announce: false,
    items: [
      {
        kind: "improved",
        text: "食品や料理の見た目を画像生成で代用せず資料が無いときは無いと伝えること、量や根拠を問われた際は前置きを省き結論・食品と数値・次の手の順で答えること、本人が示した前提を根拠なく変えないルールを MCP サーバーの指示に追加しました。",
      },
    ],
  },
  {
    id: "2026-12-26",
    title: "log_meal の保存前確認とラベル未確認時の記録手順を改善しました",
    scope: "all",
    announce: false,
    items: [
      {
        kind: "improved",
        text: "パッケージのみで栄養成分表示が読めない市販品が含まれる場合、その品目を「ラベル確認待ち」で保留しつつ確定済みの残り品目を先に記録するルールを MCP の指示と log_meal 説明に明記しました。",
      },
      {
        kind: "improved",
        text: "log_meal の dish で味の無いだし汁（かつおだし・昆布だし等）が計算対象（counted）に含まれた場合や、麺類・汁物系でつゆ・調味料が未計上のまま seasoningStatus: \"included\" が指定された場合に、保存前に確認レスポンスを返して修正を促すようにしました。",
      },
    ],
  },
  {
    id: "2026-12-25-4",
    title: "トップページと OGP のイラストを「ざっくり申告」が伝わるデザインに刷新しました",
    scope: "saas",
    announce: false,
    items: [
      {
        kind: "improved",
        text: "トップページのヒーロー画像および SNS シェア時のプレビュー画像（OGP）を、宇宙飛行士の世界観はそのままに「お寿司8貫とビール」のようなざっくりした申告で気軽に PFC 食事ログをつけられることが伝わるイラストへ更新しました。",
      },
    ],
  },
  {
    id: "2026-12-25-3",
    title: "トップページに接続用 MCP サーバー URL と対応プランの案内を追加しました",
    scope: "saas",
    announce: false,
    items: [
      {
        kind: "improved",
        text: "トップページに MCP サーバー URL を掲載し、事前にアカウントを作成しなくても AI クライアントへの URL 追加から Google サインイン・14 日間無料トライアル開始・アクセス許可まで続けて進められる手順を案内するようにしました。",
      },
      {
        kind: "improved",
        text: "トップページ・アカウント画面・FAQ で、Claude（無料プランを含む対応条件・2026年12月時点）および ChatGPT からの接続条件を具体的に案内するようにしました。",
      },
      {
        kind: "improved",
        text: "Google サインイン前の確認画面から利用規約・プライバシーポリシーを別タブで開けるようにし、接続手続きの途中で規約を確認しても元の画面に戻りやすくしました。",
      },
    ],
  },
  {
    id: "2026-12-25-2",
    title: "サインアウト時に同一アカウントの全ブラウザセッションを終了するようにしました",
    scope: "saas",
    announce: false,
    items: [
      {
        kind: "improved",
        text: "アカウント画面からサインアウトした際、使用中のブラウザだけでなく同一アカウントでログインしている他のブラウザや端末のセッションも終了するようにしました。あわせてアカウント画面に全端末からログアウトされる旨の案内を追加しました。",
      },
    ],
  },
  {
    id: "2026-12-25",
    title: "トップページのスマートフォン表示で会話例が最初に見えるようレイアウトを調整しました",
    scope: "saas",
    announce: false,
    items: [
      {
        kind: "improved",
        text: "スマートフォンなどの画面幅（幅 720px 以下）でアクセスした際に、ヒーローの直後に食事記録の会話例が表示されるようにし、最初の画面で使い方が把握しやすくなるようレイアウトを調整しました。",
      },
    ],
  },
  {
    id: "2026-12-24-3",
    title: "料理記録（log_meal）のつゆ・調味料ステータス（seasoningStatus）の判定基準を明確にしました",
    scope: "all",
    announce: false,
    items: [
      {
        kind: "improved",
        text: "log_meal の dish で指定する seasoningStatus の説明を整え、麺類・汁物・煮物などで具材やルウ等の一部調味料だけ申告され、めんつゆ・しょうゆ等の有無や量が不明で材料に含めていない場合は included ではなく unknown を選ぶ基準を明確にしました。",
      },
    ],
  },
  {
    id: "2026-12-24-2",
    title: "似た食品の候補を探すツール（suggest_related_foods）を追加し、消費ペースの案内を整えました",
    scope: "all",
    announce: true,
    items: [
      {
        kind: "added",
        text: "基準の食品に似た食品の候補を返す読み取り専用ツール suggest_related_foods を追加しました。scope で「記録したことのある食品（used、既定）」と「食品マスタ全体（all）」を選べ、100g あたりの比較用栄養値（per100g、nutrients 指定対応）とスコア内訳（nutrientScore / nameScore）、グラム換算できず除外した食品一覧（skipped）を返します。",
      },
      {
        kind: "improved",
        text: "似た食品のスコア計算でエネルギー密度の違いも考慮するようにし、濃縮された粉類や高カロリーな揚げ物が牛乳などの日常食品より上位に出にくくなりました。",
      },
      {
        kind: "fixed",
        text: "get_consumption の説明文を実挙動（合計グラム・週／月／年あたりのペース）に合わせて修正し、消費量の集計（例: 牛乳を月にどれだけ飲むか）や置き換え候補探しで保存済みグループ・suggest_related_foods と組み合わせる手順、体積への換算は目安として案内する旨を追記しました。",
      },
    ],
  },
  {
    id: "2026-12-24",
    title: "料理記録でつゆ・調味料の抜けを保存前に確認し、1食の食塩合計を返すようにしました",
    scope: "all",
    announce: true,
    items: [
      {
        kind: "added",
        text: "log_meal の dish でつゆ・調味料の扱い（seasoningStatus: included / none / unknown）の指定を必須にしました。未指定のときは1件も保存せず確認を返し、unknown のときは計算できた食塩を残したまま、meal / day / get_daily_summaries で食塩が少なく出ている可能性を案内します。",
      },
      {
        kind: "added",
        text: "成分表の食材（菓子類・し好飲料類・調理済み流通食品類・利用者登録食品・recipe を除く）を2種類以上、別々の food で送ったときに separateFoods: true が無ければ、呼び出し全体を1件も保存せず「dish にまとめる」か「separateFoods: true で送り直す」かの確認を返すようにしました。",
      },
      {
        kind: "improved",
        text: "log_meal の1食合計（meal）に食塩（saltG）と食塩の値が無い品目数（saltMissingCount）を追加し、ツール説明で味の無いだし・水（excluded）とめんつゆ等の味の付いたつゆ・調味料（counted）の区別を明確にしました。",
      },
    ],
  },
  {
    id: "2026-12-23-6",
    title: "既存データを置き換えられる MCP ツールの破壊的操作ヒントを動作に合わせました",
    scope: "all",
    announce: false,
    items: [
      {
        kind: "fixed",
        text: "id を渡すと既存データを置き換えられる create_blend_food と save_consumption_group のツール注釈（annotations.destructiveHint）を false から true に修正しました。",
      },
    ],
  },
  {
    id: "2026-12-23-5",
    title: "同じ食品の重複登録と、短時間の同じ食事記録の二重登録を防ぐようにしました",
    scope: "all",
    announce: false,
    items: [
      {
        kind: "improved",
        text: "食品を新規登録するときに、正規化した名前・基準（100gあたり／1単位あたり）・エネルギー・PFC が同じ未削除の登録食品が既にある場合は、新しく作らず既存の食品 ID を返すようにしました。",
      },
      {
        kind: "improved",
        text: "食事記録（log_meal）で、直前10秒以内に同じ日付・食事区分・食品・量・単位の未削除の記録が既にある場合は、二重に登録せず既存の記録を返すようにしました（10秒を超えた記録はこれまでどおり新規に登録されます）。",
      },
      {
        kind: "improved",
        text: "create_food の説明に、市販品を登録する前に search_foods / resolve_foods で既存の登録食品を探す案内を追記しました。",
      },
    ],
  },
  {
    id: "2026-12-23-4",
    title: "週次の読み取り（get_weekly_summary）と、日ごとのエネルギー比カバー率を追加しました",
    scope: "all",
    announce: true,
    items: [
      {
        kind: "added",
        text: "週の開始日から最大7日間（JST の今日より未来の日は除外）を集計する get_weekly_summary を追加しました。記録日のエネルギー・PFC 平均に加え、栄養素ごとの有効日数・7日平均・推定/類似品の割合・確信度（high / medium / low）・値が欠けている主な品目（上位5件）を返します。",
      },
      {
        kind: "added",
        text: "get_daily_summaries の coverage に、その日に記録した総エネルギーに対するカバー率（coverageRatio）と、値あり品目に占める推定・類似品由来のエネルギー割合（estimatedRatio / lowConfidenceRatio）を追加しました（品目数の missing / estimated / lowConfidence はそのまま残ります）。",
      },
      {
        kind: "improved",
        text: "get_weekly_summary の説明に、確信度が low の栄養素は不足の判定・提案（サジェスト）に使わず欠けている品目を添えるだけにする方針を明記しました。",
      },
    ],
  },
  {
    id: "2026-12-23-3",
    title: "update_meal_log で量を直したとき、記録時の丸める前の基準値から計算し直すようにしました",
    scope: "all",
    announce: false,
    items: [
      {
        kind: "fixed",
        text: "update_meal_log で量を修正したときに、丸め済みの保存値ではなく記録時の丸める前の基準値（食品・レシピ・料理・分解）から計算し直して最後に丸めるようにしました。少ない量で一度記録してから大きい量に直しても栄養値がずれにくく、何度直しても誤差がたまりません。",
      },
      {
        kind: "fixed",
        text: "記録後に食品マスタやレシピを修正しても、過去の記録の量を直すときは記録時の基準値を使い続けます（基準値を持たない過去の記録はこれまでどおり保存値からの比で計算します）。",
      },
    ],
  },
  {
    id: "2026-12-23-2",
    title: "未来日の目標を登録していても、get_profile と get_targets が今日有効な目標を返すようにしました",
    scope: "all",
    announce: false,
    items: [
      {
        kind: "fixed",
        text: "get_profile と get_targets が、読み取り時点の今日（JST）の日付で有効なエネルギー・PFC および食塩・糖質・微量栄養素の目標を履歴から選ぶようにしました。未来日の予約目標は開始日（JST）になるまで現在の目標に出ず、get_targets の履歴にはそのまま表示されます（履歴が無く設定だけにある既存データはこれまでどおり読めます）。",
      },
      {
        kind: "fixed",
        text: "未来日の目標だけが登録されている場合、get_profile と get_targets では現在の目標を未設定（各項目 null・栄養素目標は空）として返し、初回の targetGuide は出さないようにしました。",
      },
    ],
  },
  {
    id: "2026-12-23",
    title: "料理・レシピ記録で欠けた栄養素を不明として扱い、未対応の部品があることを示すようにしました",
    scope: "all",
    announce: false,
    items: [
      {
        kind: "fixed",
        text: "dish（部品分解）とレシピの記録・合計計算で、計算対象の部品・材料のうち1つでも値が無い食塩・微量栄養素は部分合計にせず不明（null）として扱い、日ごとの coverage.missing に数えられるようにしました（だし・水などの excluded 部品は数えません）。",
      },
      {
        kind: "improved",
        text: "未対応・不明な部品や材料（unmatched / unknown）を含む dish・レシピの記録に basis.hasUnmatchedParts を残し、日ごとの集計と log_meal 応答に hasIncomplete・incompleteCount を返すようにしました。",
      },
    ],
  },
  {
    id: "2026-12-21",
    title: "成分表に無い調理法や料理名の訂正時に、材料へ分解して記録しやすくしました",
    scope: "all",
    announce: true,
    items: [
      {
        kind: "improved",
        text: "竜田揚げ・照り焼き・炒め物など成分表にその調理法が無い一般料理や、料理名・調理法を訂正したときに、別の調理法の食品で押し切らず、主材・衣・吸油分・調味料などの材料へ分解して成分表から計算する流れを優先するようにしました（近い食品での代用は最終手段にします）。",
      },
      {
        kind: "improved",
        text: "ラベルが手に入らない市販品・外食チェーン・総菜をウェブで調べて登録するときの参照先を、メーカー・外食チェーン公式や公的データベースの公表値（または同カテゴリの公式類似品）に絞り、個人ブログや出典不明の推定記事は使わないようにしました。",
      },
      {
        kind: "improved",
        text: "あじ・さば・いわし（カタカナ表記を含む）を成分表の食品へ照合しやすくし、記録済みの食品の変更や材料分解への差し替えも案内しやすくしました。",
      },
    ],
  },
  {
    id: "2026-12-19-3",
    title: "読み取りツールが AI に返す栄養素を絞り、空の項目を省くようにしました",
    scope: "all",
    announce: false,
    items: [
      {
        kind: "changed",
        text: "日ごとの合計・食事記録一覧・食品検索・よく使う食品・ID指定の食品取得・レシピ一覧は、既定でエネルギー・PFC・食塩だけを返すようにしました。糖質（sugarG）や微量栄養素が必要なときは、nutrients 引数にキーの配列または \"all\" を渡すと取得できます。",
      },
      {
        kind: "improved",
        text: "上記の読み取りツールと resolve_foods で、値が空（null）の栄養素を返さないようにしました（キーが無い項目は不明であり 0 ではありません）。AI とのやり取りで消費するデータ量を減らせます。",
      },
    ],
  },
  {
    id: "2026-12-19-2",
    title: "目標を自由に設定できるようにし、食事摂取基準（2025年版）の目安を参照できるようにしました",
    scope: "all",
    announce: true,
    items: [
      {
        kind: "added",
        text: "食塩・糖質・微量栄養素にも日付つきの目標（下限・上限・未満・出どころ）を設定できるようにしました。本人の了承があれば複数項目をまとめて設定でき、日ごとの残りと直近7日間（値がそろった日）の平均も確認できます。",
      },
      {
        kind: "added",
        text: "厚生労働省「日本人の食事摂取基準（2025年版）」（18歳以上）の参考値を返す get_reference_intakes を追加しました。目標が未設定の初回・聞かれたとき・初めて目標にする項目だけ参考として示し、年齢・性別・身体活動レベルは保存しません。",
      },
      {
        kind: "improved",
        text: "kcal・PFC の目標は1項目からでも設定できるようにし、エネルギー比率（％）で指定したときはサーバー側でグラムに換算します。",
      },
    ],
  },
  {
    id: "2026-12-19",
    title: "成分表から導けない市販品をウェブで調べるとき、メーカー公式と類似品を区別できるようにしました",
    scope: "all",
    announce: false,
    items: [
      {
        kind: "added",
        text: "成分表や分解を優先しつつ、ラベルが手に入らない市販品をウェブで調べて登録するときに、メーカー公式ページの公表値か、類似品の公表値かを URL と合わせて残せるようにしました。",
      },
      {
        kind: "improved",
        text: "類似品から取った値は確信度が低い推定値として記録し、日ごとの合計でも件数と栄養素ごとの内訳が分かるようにしました。",
      },
    ],
  },
  {
    id: "2026-12-18",
    title: "扱える栄養素を増やし、ラベルに無い値を成分表から推定して埋められるようにしました",
    scope: "all",
    announce: true,
    items: [
      {
        kind: "added",
        text: "ビタミンA・E・K、ナイアシン、コレステロール、亜鉛、リン、銅、飽和脂肪酸、n-3系脂肪酸と、糖質（炭水化物 − 食物繊維）を記録・集計できるようにしました。単位と定義は AI に「栄養素の定義を見せて」と頼むと確認できます。",
      },
      {
        kind: "added",
        text: "市販品のラベルに無い栄養素を、品目を成分表の食品に分けて（例: おにぎり → ご飯・海苔・鮭）推定して埋められるようにしました。ラベルにある値はそのまま使い、推定した値は推定と分かるように記録します。同じ品目の分け方は次の記録に引き継がれ、あとから直せます。",
      },
      {
        kind: "improved",
        text: "日ごとの合計に、栄養素ごとに「何品中何品に値があるか」と、推定値を含む品目の数を付けました。",
      },
    ],
  },
  {
    id: "2026-12-17-2",
    title: "記事一覧ページを公開しました",
    scope: "saas",
    announce: false,
    items: [
      {
        kind: "added",
        text: "ごまめしの使い方や設計を紹介する note・Zenn の記事をまとめた記事一覧ページ（/articles）を追加しました。",
      },
    ],
  },
  {
    id: "2026-12-17",
    title: "よくある質問（FAQ）ページを公開しました",
    scope: "saas",
    announce: false,
    items: [
      {
        kind: "added",
        text: "対応 AI クライアント・栄養計算の仕組み・写真からの記録・市販品の扱い・料金やデータの書き出し・セルフホストなどをまとめた FAQ ページ（/faq）を追加しました。",
      },
    ],
  },
  {
    id: "2026-12-15",
    title: "ホスティング版（SaaS）を公開しました",
    scope: "saas",
    announce: false,
    items: [
      {
        kind: "added",
        text: "Google アカウントでサインインして使えるホスティング版を公開しました（初回 14 日間無料トライアル・月額プラン・JSON 書き出し・即時退会に対応）。",
      },
      {
        kind: "added",
        text: "更新履歴ページ（/updates）と、AI 経由で未読の更新をお知らせする仕組みを追加しました。",
      },
    ],
  },
];

export const RELEASE_ID_RE = /^(\d{4}-\d{2}-\d{2})(?:-([2-9]|[1-9]\d+))?$/;

export interface ParsedReleaseId {
  readonly date: string;
  readonly seq: number;
}

/** Parses `YYYY-MM-DD` (seq 1) or `YYYY-MM-DD-N` (seq >= 2) if valid. */
export function parseReleaseId(id: string): ParsedReleaseId | null {
  const m = RELEASE_ID_RE.exec(id);
  if (!m || !m[1] || !isValidIsoDay(m[1])) return null;
  return {
    date: m[1],
    seq: m[2] ? Number(m[2]) : 1,
  };
}

/** Returns true when `id` is a valid release id. */
export function isValidReleaseId(id: string): boolean {
  return parseReleaseId(id) !== null;
}

/** Extracts the calendar date (`YYYY-MM-DD`) from a valid release id, or null. */
export function dateOfReleaseId(id: string): string | null {
  return parseReleaseId(id)?.date ?? null;
}

/**
 * Compares two valid release ids chronologically: returns negative if `a < b`,
 * 0 if equal, positive if `a > b`. Numeric suffixes are compared numerically
 * so `-10` is newer than `-2`.
 */
export function compareReleaseIds(a: string, b: string): number {
  const pa = parseReleaseId(a);
  const pb = parseReleaseId(b);
  if (!pa) throw new Error(`Invalid release id: ${a}`);
  if (!pb) throw new Error(`Invalid release id: ${b}`);
  if (pa.date !== pb.date) return pa.date < pb.date ? -1 : 1;
  return pa.seq - pb.seq;
}

/** Returns human-readable validation problems for a release notes array (empty when valid). */
export function validateReleaseNotes(notes: readonly ReleaseNote[]): string[] {
  const problems: string[] = [];
  const seenIds = new Set<string>();
  let prevValidId: string | null = null;

  for (let i = 0; i < notes.length; i++) {
    const note = notes[i]!;
    const parsed = parseReleaseId(note.id);
    if (!parsed) {
      problems.push(`[${i}] invalid release id: ${JSON.stringify(note.id)}`);
    } else {
      if (seenIds.has(note.id)) {
        problems.push(`[${i}] duplicate release id: ${note.id}`);
      }
      seenIds.add(note.id);
      if (prevValidId !== null && compareReleaseIds(prevValidId, note.id) <= 0) {
        problems.push(`[${i}] release notes must be strictly newest-first (${prevValidId} before ${note.id})`);
      }
      prevValidId = note.id;
    }

    if (note.title.trim() === "") {
      problems.push(`[${i}] (${note.id}) title must be non-empty`);
    }
    if (!Object.hasOwn(RELEASE_SCOPE_LABELS, note.scope)) {
      problems.push(`[${i}] (${note.id}) invalid scope: ${String(note.scope)}`);
    }
    if (typeof note.announce !== "boolean") {
      problems.push(`[${i}] (${note.id}) announce must be a boolean`);
    }
    if (note.items.length === 0) {
      problems.push(`[${i}] (${note.id}) items must not be empty`);
    }
    for (let j = 0; j < note.items.length; j++) {
      const item = note.items[j]!;
      if (!Object.hasOwn(RELEASE_ITEM_KIND_LABELS, item.kind)) {
        problems.push(`[${i}].items[${j}] (${note.id}) invalid kind: ${String(item.kind)}`);
      }
      if (item.text.trim() === "") {
        problems.push(`[${i}].items[${j}] (${note.id}) item text must be non-empty`);
      }
    }
  }

  return problems;
}

/** Returns the newest release id in `notes`, or `null` when empty. */
export function latestReleaseId(notes: readonly ReleaseNote[] = RELEASE_NOTES): string | null {
  return notes[0]?.id ?? null;
}

/** Returns the version string advertised by MCP `serverInfo`. */
export function serverVersion(notes: readonly ReleaseNote[] = RELEASE_NOTES): string {
  return latestReleaseId(notes) ?? FALLBACK_SERVER_VERSION;
}

/** Returns true when a release scope applies to the given deployment mode. */
export function matchesScope(scope: ReleaseScope, mode: ReleaseMode): boolean {
  return scope === "all" || scope === mode;
}

/** Filters `notes` (preserving newest-first order) to entries relevant for `mode`. */
export function releasesForMode(
  mode: ReleaseMode,
  notes: readonly ReleaseNote[] = RELEASE_NOTES,
): readonly ReleaseNote[] {
  return notes.filter((n) => matchesScope(n.scope, mode));
}

export interface ProfileReleaseUpdate {
  readonly id: string;
  readonly date: string;
  readonly title: string;
  readonly items: readonly ReleaseItem[];
  readonly url?: string;
}

export interface PendingUpdatesOptions {
  readonly mode: ReleaseMode;
  readonly lastSeenId: string | null;
  readonly siteOrigin?: string | null;
  readonly accountCreatedAt?: number | null;
  readonly notes?: readonly ReleaseNote[];
  readonly now?: number;
}

function httpOrigin(origin: string | null | undefined): string | null {
  if (!origin) return null;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

/**
 * Resolves unread, announce-eligible release notes for the `get_profile` MCP
 * response, excluding entries older than `RELEASE_ANNOUNCE_WINDOW_DAYS` (JST)
 * or strictly older than a new account's creation day when no read cursor has
 * been recorded yet. Returned entries keep newest-first order.
 */
export function pendingProfileUpdates(opts: PendingUpdatesOptions): ProfileReleaseUpdate[] {
  const notes = opts.notes ?? RELEASE_NOTES;
  const now = opts.now ?? Date.now();
  const today = jstDay(now);
  const base = opts.mode === "saas" ? httpOrigin(opts.siteOrigin) : null;

  const validLastSeen =
    opts.lastSeenId && isValidReleaseId(opts.lastSeenId) ? opts.lastSeenId : null;
  const createdDay =
    validLastSeen === null && opts.accountCreatedAt != null
      ? jstDay(opts.accountCreatedAt)
      : null;

  const out: ProfileReleaseUpdate[] = [];
  for (const note of notes) {
    if (!note.announce) continue;
    if (!matchesScope(note.scope, opts.mode)) continue;
    const date = dateOfReleaseId(note.id);
    if (!date) continue;
    if (validLastSeen !== null && compareReleaseIds(note.id, validLastSeen) <= 0) continue;
    if (createdDay !== null && date < createdDay) continue;
    const displayUntil = addDays(date, RELEASE_ANNOUNCE_WINDOW_DAYS);
    if (today > displayUntil) continue;

    out.push({
      id: note.id,
      date,
      title: note.title,
      items: note.items.map((item) => ({ kind: item.kind, text: item.text })),
      ...(base ? { url: `${base}/updates#${note.id}` } : {}),
    });
  }
  return out;
}

/** Renders `CHANGELOG.md` from `notes`. */
export function renderChangelogMarkdown(notes: readonly ReleaseNote[] = RELEASE_NOTES): string {
  const lines: string[] = [
    "# 更新履歴（Changelog）",
    "",
    "<!-- server/src/releaseNotes.ts から生成したファイル。直接編集せず、releaseNotes.ts を直して bun run gen:changelog を実行する。 -->",
    "",
    "ごまめしの利用者向け変更履歴です。セルフホスト環境を更新する際の確認にも使えます。",
  ];

  if (notes.length === 0) {
    lines.push("", "まだ更新履歴はありません。");
    return `${lines.join("\n")}\n`;
  }

  for (const note of notes) {
    const scopeSuffix =
      note.scope === "all"
        ? ""
        : note.scope === "saas"
          ? " [SaaS]"
          : " [セルフホスト]";
    lines.push("", `## ${note.id} — ${note.title}${scopeSuffix}`, "");
    for (const item of note.items) {
      lines.push(`- **${RELEASE_ITEM_KIND_LABELS[item.kind]}**: ${item.text}`);
    }
  }

  return `${lines.join("\n")}\n`;
}
