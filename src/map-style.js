// 地図スタイル（MapLibre Style Specification の JSON）を、PLATEAU の建物を重ねる前提に合わせて書き換える。
// スタイルの配信元ごとにレイヤー名は違うので、レイヤーの種類と中身だけを見て判断する。

export const BUILDINGS_LAYER_ID = 'plateau-buildings';

// 地図を使わない（または読み込めなかった）ときの、地面だけのスタイル
export const EMPTY_STYLE = {
	version: 8,
	sources: {},
	layers: [ { id: 'background', type: 'background', paint: { 'background-color': '#c9d1da' } } ],
};

// 視点を傾けたときの空と、地平線付近のかすみ（スタイルに指定がない場合だけ使う）
export const SKY_COLOR = '#dfe6ee';
const DEFAULT_SKY = {
	'sky-color': '#a9c6e8',
	'horizon-color': SKY_COLOR,
	'fog-color': SKY_COLOR,
	'sky-horizon-blend': 0.6,
	'horizon-fog-blend': 0.7,
	'fog-ground-blend': 0.6,
	'atmosphere-blend': 0,
};

// 道路名のように線に沿って地面に置くラベルか（ズームによって切り替える式も、線を含めば線とみなす）
function isLinePlaced( layer ) {

	const placement = layer.layout?.[ 'symbol-placement' ];
	return placement !== undefined && JSON.stringify( placement ).includes( 'line' );

}

// 名称（name 系の項目）を出しているラベルか。路線番号などは対象外
function showsName( layer ) {

	const field = layer.layout?.[ 'text-field' ];
	return field !== undefined && /["{]name[:_"}]/.test( JSON.stringify( field ) );

}

/**
 * @param {object} style スタイル JSON（変更しない）
 * @param {object} [options]
 * @param {boolean} [options.labels=true] false でラベルをすべて外す
 * @param {string} [options.language='ja'] ラベルに使う言語。'' でスタイルのまま
 * @returns {{ style: object, insertBefore: string | null }} 書き換えたスタイルと、建物レイヤーを差し込む位置（このレイヤーの直前。null は末尾）
 */
export function adjustStyle( style, { labels = true, language = 'ja' } = {} ) {

	const below = []; // 建物より下に描くもの: 地面・道路・線路と、線に沿うラベル（建物に隠れる）
	const above = []; // 建物より上に描くもの: 地名・駅・施設などの点のラベル（常に見える）
	for ( const layer of style.layers ?? [] ) {

		// 地図側の建物は出さない（PLATEAU の建物と重なる）
		if ( layer[ 'source-layer' ] === 'building' || layer.type === 'fill-extrusion' ) continue;

		if ( layer.type !== 'symbol' ) {

			below.push( layer );
			continue;

		}

		if ( ! labels ) continue;

		let adjusted = layer;
		if ( language && showsName( layer ) ) {

			// 欧文と現地語の 2 行表示などをやめ、指定の言語（なければ現地の表記）だけを出す
			adjusted = { ...layer, layout: { ...layer.layout, 'text-field': [ 'coalesce', [ 'get', `name:${ language }` ], [ 'get', 'name' ] ] } };

		}

		( isLinePlaced( layer ) ? below : above ).push( adjusted );

	}

	// 建物の位置合わせは「平面の地図・メルカトル図法」が前提なので、地形（標高）と地球儀表示の指定は外す
	const { terrain, ...rest } = style; // eslint-disable-line no-unused-vars
	return {
		style: { ...rest, projection: { type: 'mercator' }, layers: [ ...below, ...above ], sky: style.sky ?? DEFAULT_SKY },
		insertBefore: above[ 0 ]?.id ?? null,
	};

}
