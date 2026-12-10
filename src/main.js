// PLATEAU LOD2 建築物モデルの最小ビューア
// 構成: MapLibre GL JS（地図・ラベル・視点操作）を土台にし、その上に three.js + 3d-tiles-renderer の建物を重ねる。
// 軽さに効く設定と、その効果を測るための計測表示だけを入れている。
import * as THREE from 'three';
import { Map as MapLibreMap, NavigationControl, LngLat, setWorkerUrl } from 'maplibre-gl';
import mapWorkerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url';
import 'maplibre-gl/dist/maplibre-gl.css';
import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js';
import { KTX2Loader } from 'three/addons/loaders/KTX2Loader.js';
import { TilesRenderer, B3DMLoader, MemoryUtils, WGS84_ELLIPSOID } from '3d-tiles-renderer';
import { GLTFExtensionsPlugin, UnloadTilesPlugin, UpdateOnChangePlugin } from '3d-tiles-renderer/plugins';
import { adjustStyle, BUILDINGS_LAYER_ID, EMPTY_STYLE, SKY_COLOR } from './map-style.js';

setWorkerUrl( mapWorkerUrl ); // 地図タイルの解析を行うワーカー

// ---------------------------------------------------------------------------
// 設定（すべて URL パラメータで上書きできる。README の表を参照）
// ---------------------------------------------------------------------------
const q = new URLSearchParams( location.search );
const coarse = matchMedia( '(pointer: coarse)' ).matches; // タッチ端末は控えめな初期値にする
const num = ( key, fallback ) => {

	const v = parseFloat( q.get( key ) );
	return Number.isFinite( v ) ? v : fallback;

};

const cfg = {
	api: q.get( 'api' ) ?? 'https://api.plateauview.mlit.go.jp/datacatalog/3dtiles',
	wards: ( q.get( 'wards' ) ?? '13101,13116' ).split( ',' ).map( s => s.trim() ).filter( Boolean ),
	urls: q.getAll( 'url' ), // 自前ホスティングの tileset.json を直接指定する場合（複数可）
	lod: q.get( 'lod' ) ?? 'lod2', // lod1 / lod2 / maxlod2 ...
	year: q.get( 'year' ) ?? '2025', // 西暦4桁 or latest
	texture: q.get( 'tex' ) !== '0', // 0 でテクスチャなし版（notexture）
	mapStyle: q.get( 'mapstyle' ) ?? 'https://tiles.openfreemap.org/styles/liberty', // 地図のスタイル（MapLibre 用の JSON の URL）。none で地図なし
	labels: q.get( 'labels' ) !== '0', // 0 で地図のラベルを出さない
	labelPitch: num( 'labelpitch', 70 ), // 傾きがこの角度（度）以上のとき、地名・駅・施設のラベルを建物の奥に描く（建物に隠れる）
	flat: q.get( 'flat' ) !== '0', // 建物を地図の面に揃える（地形の起伏を無視する）。0 で元の高さのまま
	errorTarget: num( 'err', coarse ? 24 : 16 ), // 画面上の許容誤差(px)。大きいほど粗く・軽い
	autoDetail: q.get( 'auto' ) !== '0', // メモリ予算に収まらないとき、テクスチャ解像度→詳細度(err)の順に自動で落とす
	cacheMB: num( 'cache', coarse ? 160 : 1536 ), // タイルのメモリ予算(MB)。全タイルセットで共有
	texQuality: num( 'texq', coarse ? 1 : 1.5 ), // テクスチャ解像度の係数。画面の 1 画素あたり何テクセルまで持つか。0 で距離に応じた調整を無効化
	texMax: num( 'texmax', - 1 ), // タイル 1 枚あたりのテクスチャ総量の上限（一辺換算 px）。0 で無制限、指定なしは予算の 1/8 まで
	anisotropy: num( 'aniso', coarse ? 1 : 4 ), // 異方性フィルタの強さ。斜めから見た面のテクスチャがぼけにくくなる（メモリは増えない）。1 で無効
	resizeWorker: q.get( 'worker' ) !== '0', // テクスチャの縮小をワーカーで行う（0 でメインスレッド。比較用）
	pixelRatio: num( 'dpr', coarse ? 1.5 : 2 ), // devicePixelRatio の上限
	unloadDelay: num( 'unload', 2000 ), // 非表示タイルの GPU データを解放するまでの猶予(ms)
	lambert: q.get( 'mat' ) !== 'standard', // PBR マテリアルを軽い Lambert に差し替える
	antialias: q.has( 'aa' ) ? q.get( 'aa' ) !== '0' : ! coarse,
	benchSeconds: num( 'bench', 10 ),
	panel: q.get( 'panel' ) === '1', // 情報パネル（数値表示と操作ボタン）を開いた状態で始める。既定は閉じた状態
};

const WARD_NAMES = { 13101: '千代田区', 13116: '豊島区' };

// 公式データカタログ API の複合 tileset.json: <地域>-<種別>-<LOD>[-notexture]-<年度>
const specUrl = code => `${ cfg.api }/${ code }-bldg-${ cfg.lod }${ cfg.texture ? '' : '-notexture' }-${ cfg.year }/tileset.json`;

const sources = cfg.urls.length > 0
	? cfg.urls.map( ( url, i ) => ( { name: `URL${ i + 1 }`, url } ) )
	: cfg.wards.map( code => ( { name: WARD_NAMES[ code ] ?? code, url: specUrl( code ) } ) );

const MB = 1024 * 1024;
// メモリ予算（設定値）。タイルキャッシュの上限（lruCache.maxBytesSize）は通常これと同じ。
// 最も粗いタイルすら入らないときだけ、自動調整が一時的にキャッシュの上限を広げる（adjustQuality）
const budgetBytes = () => cfg.cacheMB * MB;
const DEG = Math.PI / 180;
const panelEl = document.getElementById( 'panel' ); // 情報パネル（数値表示 + 操作ボタン）
const toggleEl = document.getElementById( 'toggle' ); // パネルを出し入れするボタン
const hudEl = document.getElementById( 'hud' );
const barEl = document.getElementById( 'bar' );
const state = { lodColors: false, labels: true, lastError: '', notice: '' };

// ---------------------------------------------------------------------------
// 地図（MapLibre GL JS）
// 地面の地図・ラベル・視点操作は地図エンジンに任せる。建物は「カスタムレイヤー」として同じ画面に描き込む。
// ---------------------------------------------------------------------------
const PLATEAU_CREDIT = '出典：国土交通省 Project PLATEAU';
const INITIAL_VIEW = { center: [ 139.7565, 35.6871 ], zoom: 15.35, pitch: 58, bearing: 0 }; // 最初のタイルセットが読めたら、その中心へ移る
const startedWithHash = location.hash.length > 1; // URL の # 以降に視点が入っていれば、それを優先する

let styleReady = false;
let insertBefore = null; // 建物レイヤーを差し込む位置（このレイヤーの直前）
const map = new MapLibreMap( {
	container: 'map',
	style: cfg.mapStyle === 'none' ? EMPTY_STYLE : cfg.mapStyle,
	...INITIAL_VIEW,
	maxPitch: 85,
	hash: true, // 視点（ズーム/緯度/経度/方位/傾き）を URL の # 以降に反映する
	pixelRatio: Math.min( window.devicePixelRatio, cfg.pixelRatio ),
	canvasContextAttributes: { antialias: cfg.antialias, powerPreference: 'high-performance' },
	attributionControl: { compact: true, customAttribution: PLATEAU_CREDIT },
	// 取得したスタイルを、建物を重ねる前提に書き換えてから使う（地図側の建物を外す、ラベルの言語と重ね順を直す）
	transformStyle: ( previous, next ) => {

		const adjusted = adjustStyle( next, { labels: cfg.labels } );
		insertBefore = adjusted.insertBefore;
		return adjusted.style;

	},
} );
map.addControl( new NavigationControl( { visualizePitch: true } ), 'top-right' );

const canvas = map.getCanvas();
const requestRender = () => map.triggerRepaint(); // 描画は必要なときだけ（静止中は GPU を使わない）

let userMoved = false;
map.on( 'movestart', e => {

	if ( e.originalEvent ) userMoved = true; // 利用者の操作による移動

} );

map.on( 'style.load', () => {

	styleReady = true;
	if ( ! map.getLayer( BUILDINGS_LAYER_ID ) ) {

		map.addLayer( buildingsLayer, insertBefore && map.getLayer( insertBefore ) ? insertBefore : undefined );
		labelsBehind = false;

	}

	updateLabelOrder();

} );

// 地名・駅・施設のラベルと建物の重なり方を、視線の角度で切り替える。
//   上から見下ろすとき: ラベルを建物の手前に描く（建物の中にある店や駅の名前も、建物に重ねて読める）
//   浅い角度で横から眺めるとき（傾きが labelPitch 以上）: ラベルを建物の奥に描く（建物に隠れる。地面が見えている場所のラベルだけ残る）
// 地図エンジンのラベルは奥行きの判定を持たないので、建物レイヤーの重ね順を入れ替えて実現する
// （1 つのラベルの一部だけが建物に隠れることがある）
let labelsBehind = false; // いま、点のラベルを建物の奥に描いているか
const LABEL_PITCH_MARGIN = 4; // 手前に戻すのは、境目よりこの角度（度）だけ起こしてから。境目で行き来させない

function updateLabelOrder() {

	if ( ! insertBefore || ! map.getLayer( BUILDINGS_LAYER_ID ) || ! map.getLayer( insertBefore ) ) return;
	const behind = map.getPitch() >= cfg.labelPitch - ( labelsBehind ? LABEL_PITCH_MARGIN : 0 );
	if ( behind === labelsBehind ) return;

	labelsBehind = behind;
	map.moveLayer( BUILDINGS_LAYER_ID, behind ? undefined : insertBefore ); // undefined = いちばん上（最後に描く）

}

map.on( 'pitch', updateLabelOrder );

map.on( 'error', e => {

	// スタイルを読み込めなかった場合（配信元に届かない、など）は、地図なしで建物だけを表示する
	if ( ! styleReady && cfg.mapStyle !== 'none' ) {

		styleReady = true;
		state.notice = `地図スタイルを読み込めません（建物のみ表示）: ${ e.error?.message ?? e.error ?? '' }`;
		insertBefore = null;
		// transformStyle を引き継ぐと、読み込めなかったスタイルの完了を待ち続けてしまうので外す
		map.setStyle( EMPTY_STYLE, { diff: false, transformStyle: undefined } );
		return;

	}

	console.warn( e.error ?? e );

} );

// ---------------------------------------------------------------------------
// 建物の描画（three.js）。地図と同じ WebGL コンテキストに描く
// ---------------------------------------------------------------------------
const renderer = new THREE.WebGLRenderer( { canvas, context: map.painter.context.gl } );
renderer.autoClear = false; // 地図の描いた内容を消さない
renderer.resetState();
map.painter?.context?.setDirty?.(); // three.js の初期化が変えた GL の状態を、地図側に取り直させる

const scene = new THREE.Scene();
scene.fog = new THREE.Fog( SKY_COLOR, 5000, 18000 ); // 遠景タイルの切り替わりを目立たなくする
scene.add( new THREE.HemisphereLight( 0xffffff, 0x8a9099, 1.4 ) );
const sun = new THREE.DirectionalLight( 0xffffff, 1.6 ); // 影は使わない（シャドウマップは重い）
sun.position.set( - 0.6, 1, 0.4 );
scene.add( sun );

// カメラは地図の視点から毎フレーム作る（syncCamera）。three.js 側では動かさない
const camera = new THREE.PerspectiveCamera();
camera.matrixAutoUpdate = false;
camera.matrixWorldAutoUpdate = false;

// ---------------------------------------------------------------------------
// 座標系
// シーン座標（three.js）: 原点 = 起動時の地図の中心、X = 東、Y = 上、Z = 南、単位は m（実距離）。
// 地図は Web メルカトルで、実距離あたりの伸びが緯度で変わり、東西と南北でもわずかに違う（地球が楕円体のため。東京で約 0.45%）。
// 「シーン座標 → メルカトル座標」の変換は原点の緯度での値に固定し、緯度による差は区ごとの配置（placeSource）の倍率で吸収する
// ---------------------------------------------------------------------------
const WGS84_A = 6378137; // 長半径(m)
const WGS84_E2 = 0.00669437999014; // 離心率の 2 乗
const mercatorOf = ( lat, lon ) => ( {
	x: ( lon + Math.PI ) / ( 2 * Math.PI ),
	y: ( 1 - Math.log( Math.tan( Math.PI / 4 + lat / 2 ) ) / Math.PI ) / 2,
} );

// 緯度 lat の地点で、実距離 1m がメルカトル座標でいくつに当たるか
function mercatorScale( lat ) {

	const w = Math.sqrt( 1 - WGS84_E2 * Math.sin( lat ) ** 2 );
	const c = 2 * Math.PI * WGS84_A * Math.cos( lat );
	return {
		x: w / c, // 東へ 1m（東西方向の曲率半径 a/w から）
		y: w ** 3 / ( c * ( 1 - WGS84_E2 ) ), // 南へ 1m（南北方向の曲率半径から）
		z: 1 / c, // 上へ 1m（地図エンジンの高さの扱いに合わせる。x と y の間の値）
	};

}

const origin = ( () => {

	const center = map.getCenter();
	const lat = center.lat * DEG;
	const lon = center.lng * DEG;
	const scale = mercatorScale( lat );
	const m = mercatorOf( lat, lon );
	return { lat, lon, mx: m.x, my: m.y, sx: scale.x, sy: scale.y, sz: scale.z };

} )();

// シーン座標 → メルカトル座標（x: 東, y: 南, z: 上）
const worldToMercator = new THREE.Matrix4().set(
	origin.sx, 0, 0, origin.mx,
	0, 0, origin.sy, origin.my,
	0, origin.sz, 0, 0,
	0, 0, 0, 1,
);

function worldToLngLat( x, z ) {

	const mx = origin.mx + x * origin.sx;
	const my = origin.my + z * origin.sy;
	return new LngLat( mx * 360 - 180, Math.atan( Math.sinh( Math.PI * ( 1 - 2 * my ) ) ) / DEG );

}

function lngLatToWorld( lngLat, target = new THREE.Vector3() ) {

	const m = mercatorOf( lngLat.lat * DEG, lngLat.lng * DEG );
	return target.set( ( m.x - origin.mx ) / origin.sx, 0, ( m.y - origin.my ) / origin.sy );

}

// 地図の視点から three.js のカメラを作る。
// 地図が渡す行列（メルカトル座標 → クリップ座標）にシーン座標への変換を掛けたものを、カメラの位置・向きと投影行列に分解する。
// 地図と同じ行列から作るので、建物は地図とずれず、奥行き（デプス）の値も地図側と一致する
const _clip = new THREE.Matrix4();
const _rows = new THREE.Matrix3();
const _forward = new THREE.Vector3();
const _right = new THREE.Vector3();
const _upward = new THREE.Vector3();
const _eye = new THREE.Vector3();

function syncCamera( mainMatrix ) {

	_clip.fromArray( mainMatrix ).multiply( worldToMercator ); // シーン座標 → クリップ座標
	const e = _clip.elements; // 列優先。行 i は e[i], e[4+i], e[8+i], e[12+i]

	// クリップ座標の w は「視線方向の距離 × 倍率」なので、w の行が視線の向きになる
	_forward.set( e[ 3 ], e[ 7 ], e[ 11 ] );
	const scale = _forward.length();
	_forward.divideScalar( scale );
	_right.set( e[ 0 ], e[ 4 ], e[ 8 ] ).addScaledVector( _forward, - ( e[ 0 ] * _forward.x + e[ 4 ] * _forward.y + e[ 8 ] * _forward.z ) ).normalize();
	_upward.crossVectors( _right, _forward );

	// カメラの位置: クリップ座標の x・y・w がすべて 0 になる点
	_rows.set( e[ 0 ], e[ 4 ], e[ 8 ], e[ 1 ], e[ 5 ], e[ 9 ], e[ 3 ], e[ 7 ], e[ 11 ] ).invert();
	_eye.set( - e[ 12 ], - e[ 13 ], - e[ 15 ] ).applyMatrix3( _rows );

	camera.matrixWorld.makeBasis( _right, _upward, _forward.negate() ).setPosition( _eye );
	camera.matrix.copy( camera.matrixWorld );
	camera.matrix.decompose( camera.position, camera.quaternion, camera.scale );
	camera.matrixWorldInverse.copy( camera.matrixWorld ).invert();
	camera.projectionMatrix.multiplyMatrices( _clip, camera.matrixWorld ).multiplyScalar( 1 / scale ); // 残りが投影行列
	camera.projectionMatrixInverse.copy( camera.projectionMatrix ).invert();

	const p = camera.projectionMatrix.elements;
	camera.fov = 2 * Math.atan( 1 / p[ 5 ] ) / DEG; // 縦の画角。テクスチャ解像度の計算に使う
	camera.near = p[ 14 ] / ( p[ 10 ] - 1 );
	camera.far = p[ 14 ] / ( p[ 10 ] + 1 );

}

// ---------------------------------------------------------------------------
// タイルセット
// ---------------------------------------------------------------------------
// Draco / KTX2 のデコーダー（WASM）は、vite.config.js のプラグインが libs/ 以下に配る three.js 同梱のもの。
// タイルがこれらの圧縮を使っていなければ、実行時に取得されることはない
const LIBS = `${ import.meta.env.BASE_URL }libs/`;
const dracoLoader = new DRACOLoader().setDecoderPath( `${ LIBS }draco/` );
const ktx2Loader = new KTX2Loader().setTranscoderPath( `${ LIBS }basis/` ).detectSupport( renderer );

const lodVisible = [ 0, 0 ]; // 表示中タイルに含まれる建物数 [LOD1, LOD2]
const counted = new WeakSet();

// タイルキャッシュは全タイルセットで 1 つを共有する（ライブラリ既定のインスタンスを使う。
// 自作の LRUCache を渡すと UnloadTilesPlugin が例外を出すため、既定のものの上限だけ変える）。
// 上限はハードキャップで、溢れた分のタイルは読み込まれない（HUD の「拒否」が増える）。
// 溢れたときの対処は下の「メモリ予算に合わせた自動調整」が行う。
let lruCache = null;

for ( const src of sources ) {

	const tiles = new TilesRenderer( src.url );
	if ( lruCache === null ) {

		lruCache = tiles.lruCache;
		lruCache.maxBytesSize = cfg.cacheMB * MB;
		lruCache.minBytesSize = lruCache.maxBytesSize * 0.75;

	}

	// lat/lon: タイルセットの中心（rad）。baseHeight: その区でいちばん低い地面の楕円体高（flat=0 のときの配置に使う）
	Object.assign( src, { tiles, lat: null, lon: null, baseHeight: null, baseFromRoot: false } );

	tiles.lruCache = lruCache;
	tiles.errorTarget = cfg.errorTarget;
	tiles.registerPlugin( new GLTFExtensionsPlugin( { dracoLoader, ktxLoader: ktx2Loader, autoDispose: false } ) );
	tiles.registerPlugin( createPostProcessPlugin( src ) ); // 接地・マテリアル差し替え・テクスチャ解像度の調整
	tiles.registerPlugin( new UpdateOnChangePlugin() ); // カメラもタイルも変化がないフレームは走査を省略
	src.unload = new UnloadTilesPlugin( { delay: cfg.unloadDelay } ); // 非表示タイルを GPU から解放
	tiles.registerPlugin( src.unload );
	tiles.setCamera( camera );
	tiles.group.matrixAutoUpdate = false; // 配置は placeSource が行列で直接決める
	scene.add( tiles.group );

	tiles.addEventListener( 'load-root-tileset', () => onRootLoaded( src ) );
	tiles.addEventListener( 'load-tileset', e => onTilesetLoaded( src, e.tileset ) );
	tiles.addEventListener( 'load-model', e => onModelLoaded( e.scene, e.url ) );
	tiles.addEventListener( 'tile-visibility-change', e => onVisibilityChange( e.scene, e.visible ) );
	tiles.addEventListener( 'needs-update', requestRender ); // タイルの状態が変わったら地図ごと描き直す
	tiles.addEventListener( 'dispose-model', e => {

		onVisibilityChange( e.scene, false );
		if ( e.scene.userData.tex ) e.scene.userData.tex.disposed = true;
		forgetMarks( e.scene );

	} );
	tiles.addEventListener( 'load-error', e => {

		state.lastError = `${ src.name }: ${ e.error?.message ?? e.error } (${ e.url })`;

	} );

}

// 配置行列（ECEF = 地心直交座標 → シーン座標）を作る。
// 緯度経度 (lat, lon) の地点で地球に接する平面（東・北・上）に直してから、地図上のその地点へ移す。
// 倍率は、メルカトルの縮尺が緯度で変わる分（原点の緯度との比）。平面で近似するので、その地点から離れるほど地図とずれる
// （3km で 0.5m 程度）。uniform は倍率を 3 軸で揃える指定（東西と南北の倍率の差は 100 万分の数程度）
const Y_UP = new THREE.Matrix4().makeRotationX( - Math.PI / 2 ); // 東・北・上（Z 上）→ three.js（Y 上）
const _place = new THREE.Matrix4();

function placementMatrix( lat, lon, height, uniform, target ) {

	WGS84_ELLIPSOID.getEastNorthUpFrame( lat, lon, height, target ); // 東北上 → ECEF
	const scale = mercatorScale( lat );
	const kx = scale.x / origin.sx, ky = scale.y / origin.sy, kz = scale.z / origin.sz;
	const m = mercatorOf( lat, lon );
	return target.invert()
		.premultiply( Y_UP )
		.premultiply( uniform ? _place.makeScale( kz, kz, kz ) : _place.makeScale( kx, kz, ky ) )
		.premultiply( _place.makeTranslation( ( m.x - origin.mx ) / origin.sx, 0, ( m.y - origin.my ) / origin.sy ) );

}

// 高さの基準（地図の面に合わせる楕円体高）。flat のときは 0（建物は読み込み時に 1 棟ずつ地図の面まで下げる）。
// flat=0 のときは、その区でいちばん低い地面の高さ
const placementHeight = src => cfg.flat ? 0 : src.baseHeight ?? 0;

// タイルセット全体を、その中心の配置行列でシーンに置く。タイルの取捨選択（視界・距離の判定）はこの配置で行われる。
// 描画する建物は、これに加えてタイルごとに置き直す（alignTile）
function placeSource( src ) {

	if ( src.lat === null ) return;
	placementMatrix( src.lat, src.lon, placementHeight( src ), true, src.tiles.group.matrix ); // ライブラリは 3 軸で違う倍率を想定していない
	src.tiles.group.updateMatrixWorld( true ); // 次の tiles.update() が新しい配置で走査できるよう即時反映
	requestRender();

}

// タイル 1 枚を、そのタイルの中心の配置行列で置き直す。
// 区全体を 1 つの平面で置くだけだと、区の端で地図と 0.5〜1m ずれる（面積の大きい市区ではさらに大きい）。
// タイル単位なら、ずれはタイルの大きさで決まり、数 mm に収まる
const _exact = new THREE.Matrix4();
const _groupInverse = new THREE.Matrix4();
const _box = new THREE.Box3();
const _center = new THREE.Vector3();

function alignTile( model, tile, src ) {

	if ( src.lat === null ) return;

	let lat, lon;
	const region = tile.boundingVolume?.region; // [西, 南, 東, 北, 最低高さ, 最高高さ]
	if ( region ) {

		lon = ( region[ 0 ] + region[ 2 ] ) / 2;
		lat = ( region[ 1 ] + region[ 3 ] ) / 2;

	} else {

		// 境界ボリュームが箱や球のタイルセット: モデルの中心（ECEF）から求める
		model.updateMatrixWorld( true );
		WGS84_ELLIPSOID.getPositionToCartographic( _box.setFromObject( model ).getCenter( _center ), _carto );
		lat = _carto.lat;
		lon = _carto.lon;

	}

	// この時点の model.matrix は「タイル内の座標 → タイルセットの座標（ECEF）」。モデルは tiles.group の子として描かれるので、
	// 「group の配置を打ち消して、このタイルの配置を掛ける」行列にする
	placementMatrix( lat, lon, placementHeight( src ), false, _exact );
	model.matrix.premultiply( _exact ).premultiply( _groupInverse.copy( src.tiles.group.matrix ).invert() );
	model.matrixAutoUpdate = false; // 位置・回転・倍率から作り直させない

}

const _sphere = new THREE.Sphere();
const _carto = { lat: 0, lon: 0, height: 0 };

function onRootLoaded( src ) {

	// ルートの境界ボリューム（ECEF）から、このタイルセットの中心の緯度経度を得る
	if ( ! src.tiles.getBoundingSphere( _sphere ) ) return;
	WGS84_ELLIPSOID.getPositionToCartographic( _sphere.center, _carto );
	src.lat = _carto.lat;
	src.lon = _carto.lon;
	placeSource( src );

	// 先頭のタイルセットが読めたら、そこへ視点を移す（URL で視点が指定されているとき、操作を始めた後は動かさない）
	if ( src === sources[ 0 ] && ! startedWithHash && ! userMoved ) map.jumpTo( { center: [ src.lon / DEG, src.lat / DEG ] } );

}

function onTilesetLoaded( src, tileset ) {

	// flat=0 のときの高さの基準を決める。高さは楕円体高で入っているので、region の最低高さをその区の地面の高さに使う。
	// 公式 API の複合 tileset.json はルートの高さがダミー値（-50〜500）なので、参照先（外部タイルセット）の値を優先する
	const region = tileset?.root?.boundingVolume?.region;
	if ( cfg.flat || ! region ) return;

	const isRoot = tileset === src.tiles.rootTileset;
	if ( isRoot ) {

		src.baseHeight = region[ 4 ];
		src.baseFromRoot = true;

	} else {

		src.baseHeight = src.baseHeight === null || src.baseFromRoot ? region[ 4 ] : Math.min( src.baseHeight, region[ 4 ] );
		src.baseFromRoot = false;

	}

	placeSource( src );

}

function focus( src ) {

	if ( src.lat === null ) return;
	map.jumpTo( { center: [ src.lon / DEG, src.lat / DEG ] } ); // アニメーションなし（途中の景色のタイルを読み込ませない）

}

// 注視点（地図の中心）から東・上・南へ指定の距離(m)だけ離れた位置に視点を置く（試験・コンソール用）
function lookFrom( east, height, south ) {

	const target = map.getCenter();
	const p = lngLatToWorld( target );
	map.jumpTo( map.calculateCameraOptionsFromTo( worldToLngLat( p.x + east, p.z + south ), height, target, 0 ) );

}

// ---------------------------------------------------------------------------
// テクスチャの解像度管理
// テクスチャは GPU 上で非圧縮（幅×高さ×4 バイト + ミップマップ）になり、テクスチャ付きタイルの
// メモリの大半を占める。画面に映る大きさを超える解像度は見た目に効かないので、タイルごとに
// 「画面上の見かけの大きさ」に合わせて縮小して持つ。近づいたら元データを取り直して解像度を上げ、
// 離れたらその場で下げる。子タイルに置き換えられるタイル（読み込み中の代替表示用に保持される親）は小さく持つ
// ---------------------------------------------------------------------------
const TEX_MIN_SIDE = 64; // これより小さくはしない（一辺換算 px）
const TEX_FALLBACK_SIDE = 256; // 代替表示用のタイルの上限
const TEX_NEAR_DISTANCE = 10; // これより近いタイルは同じ扱いにする(m)。境界ボリュームの内側にいると距離は 0 になるため
const TEX_CAP_SHARE = 1 / 8; // 1 タイルのテクスチャに使ってよいメモリ予算の割合（texmax の指定がないとき）
const TEXEL_SAMPLES = 2000; // テクスチャの細かさを測るとき、メッシュごとに調べる三角形の数
const TEXEL_SIZE_MAX = 1; // 測った細かさの上限(m/テクセル)。引き伸ばされた面に平均が引きずられないようにする
const TEX_HIDDEN_GRACE = 3000; // 子タイルに置き換えられてから縮小するまでの猶予(ms)
const TEX_MAX_UPGRADES = 2; // 同時に進める高解像度化の数
const TEX_SCALE_MIN = 0.25; // メモリ不足のとき、解像度をここまで落としてから詳細度(err)を落とす
const texStats = {
	maxSeen: 0, shrinks: 0, upgrades: 0, failures: 0, pending: 0, pendingBytes: 0, resizing: 0, inWorker: 0,
	shownFull: 0, shownReduced: 0, nearest: null, // 表示中タイルの内訳（数値表示用）
};
const net = { bytes: 0, refetchBytes: 0 }; // 受信したタイルデータ量（展開後）と、高解像度化のために取り直した量
const prep = { tiles: 0, vertices: 0, ms: 0 }; // 読み込み時の位置合わせ・接地にかかった時間（確認用。コンソールの viewer.prep）
const _texSphere = new THREE.Sphere();

// タイルが持つテクスチャを、画像（Source）ごとにまとめて返す（メッシュの出現順。順序は同じファイルを読み直しても変わらない）。
// glTF では 1 枚の画像を複数の Texture が共有することがあり、その場合は GPU 側のテクスチャも共有されるので、
// 差し替えは画像単位でまとめて行う必要がある
function textureGroupsOf( model ) {

	const groups = new Map(); // Source → Set<Texture>
	model.traverse( o => {

		const map = o.material?.map;
		if ( ! map || map.isCompressedTexture || ! map.image?.width ) return;
		if ( ! groups.has( map.source ) ) groups.set( map.source, new Set() );
		groups.get( map.source ).add( map );

	} );
	return [ ...groups.values() ].map( textures => [ ...textures ] );

}

// 縮小はワーカーで行う（メインスレッドで行うと 2048px 角 1 枚あたり 10ms 前後、描画が止まる）。
// 画像は転送で受け渡す。ワーカーを使えない環境と、ワーカー内で失敗したときはメインスレッドで行う
const resizeJobs = new Map();
let resizeJobId = 0;
let resizeWorker = null;
let resizeWorkerReady = false;
if ( cfg.resizeWorker ) {

	try {

		resizeWorker = new Worker( new URL( './resize-worker.js', import.meta.url ), { type: 'module' } );
		resizeWorker.onmessage = ( { data } ) => {

			if ( data.ready ) {

				resizeWorkerReady = true; // 起動を確認してから使う（起動に失敗するワーカーへ画像を渡すと失われる）
				return;

			}

			const resolve = resizeJobs.get( data.id );
			resizeJobs.delete( data.id );
			resolve?.( data );

		};
		resizeWorker.onerror = () => {

			resizeWorkerReady = false;
			for ( const resolve of resizeJobs.values() ) resolve( { error: 'worker stopped' } ); // 渡した画像は失われた
			resizeJobs.clear();

		};

	} catch { /* Worker を作れない環境 */ }

}

// 縮小した画像を返す。元の画像は使えなくなる（ワーカーへ転送するため）。
// 元の画像ごと失われたときは null を返す
async function resizeImage( image, width, height ) {

	if ( resizeWorkerReady && image instanceof ImageBitmap ) {

		const result = await new Promise( ( resolve, reject ) => {

			const id = ++ resizeJobId;
			resizeJobs.set( id, resolve );
			try {

				resizeWorker.postMessage( { id, image, width, height }, [ image ] );

			} catch ( error ) {

				resizeJobs.delete( id );
				reject( error ); // 画像がすでに閉じられている、など

			}

		} );
		if ( ! result.error ) {

			texStats.inWorker ++;
			return result.image;

		}

		if ( ! result.image ) return null;
		image = result.image; // ワーカー内で失敗して元の画像が返ってきた。メインスレッドで処理し直す

	}

	try {

		// GLTFLoader が ImageBitmap を作るときと同じ設定（アルファ・色空間）を引き継ぐ
		const bitmap = await createImageBitmap( image, {
			resizeWidth: width, resizeHeight: height, resizeQuality: 'high',
			premultiplyAlpha: 'none', colorSpaceConversion: 'none',
		} );
		if ( bitmap.width === width && bitmap.height === height ) {

			image.close?.();
			return bitmap;

		}

		bitmap.close();

	} catch { /* 縮小オプション非対応の環境は下の canvas 経由にする */ }

	const canvas = document.createElement( 'canvas' );
	canvas.width = width;
	canvas.height = height;
	const ctx = canvas.getContext( '2d' );
	ctx.imageSmoothingQuality = 'high';
	ctx.drawImage( image, 0, 0, width, height );
	image.close?.();
	return canvas;

}

// 画像が失われたテクスチャに入れておく 1×1 の画像（描画時のエラーを防ぐ）
let blankImage = null;
function getBlankImage() {

	if ( ! blankImage ) {

		blankImage = document.createElement( 'canvas' );
		blankImage.width = blankImage.height = 1;
		const ctx = blankImage.getContext( '2d' );
		ctx.fillStyle = '#b8b8b8';
		ctx.fillRect( 0, 0, 1, 1 );

	}

	return blankImage;

}

// 元のテクスチャの細かさ: 1 テクセルが建物の表面で何 m にあたるか（表面積で重み付けした平均）。
// 三角形ごとに「実寸の面積 ÷ テクスチャ上で占めるテクセル数」の平方根を取る。測れなければ 0
const _pa = new THREE.Vector3(), _pb = new THREE.Vector3(), _pc = new THREE.Vector3();
const _ua = new THREE.Vector2(), _ub = new THREE.Vector2(), _uc = new THREE.Vector2();

function measureTexelSize( model, groups ) {

	const sizeOf = new Map(); // Texture → 元の寸法
	for ( const textures of groups ) {

		for ( const texture of textures ) sizeOf.set( texture, [ textures[ 0 ].image.width, textures[ 0 ].image.height ] );

	}

	let areaSum = 0;
	let weighted = 0;
	model.updateMatrixWorld( true );
	model.traverse( o => {

		const map = o.material?.map;
		const position = o.geometry?.getAttribute( 'position' );
		const uv = o.geometry?.getAttribute( map?.channel ? `uv${ map.channel }` : 'uv' );
		if ( ! o.isMesh || ! sizeOf.has( map ) || ! position || ! uv ) return;

		const [ width, height ] = sizeOf.get( map );
		const texelsPerUv = width * height * Math.abs( map.repeat.x * map.repeat.y ); // UV の 1×1 が何テクセルか
		const scale = Math.cbrt( Math.abs( o.matrixWorld.determinant() ) ); // ノードの拡大率（通常は 1）
		const index = o.geometry.index;
		const count = Math.floor( ( index ? index.count : position.count ) / 3 );
		const step = Math.max( 1, Math.floor( count / TEXEL_SAMPLES ) ); // 大きなメッシュは間引いて調べる
		for ( let t = 0; t < count; t += step ) {

			const a = index ? index.getX( t * 3 ) : t * 3;
			const b = index ? index.getX( t * 3 + 1 ) : t * 3 + 1;
			const c = index ? index.getX( t * 3 + 2 ) : t * 3 + 2;
			_pa.fromBufferAttribute( position, a );
			_pb.fromBufferAttribute( position, b ).sub( _pa );
			_pc.fromBufferAttribute( position, c ).sub( _pa );
			const area = 0.5 * _pb.cross( _pc ).length() * scale * scale;
			_ua.fromBufferAttribute( uv, a );
			_ub.fromBufferAttribute( uv, b ).sub( _ua );
			_uc.fromBufferAttribute( uv, c ).sub( _ua );
			const texels = 0.5 * Math.abs( _ub.cross( _uc ) ) * texelsPerUv;
			if ( ! ( area > 0 ) || ! ( texels > 0 ) ) continue;
			weighted += area * Math.min( Math.sqrt( area / texels ), TEXEL_SIZE_MAX );
			areaSum += area;

		}

	} );
	return areaSum > 0 ? weighted / areaSum : 0;

}

// 1 タイルが持てるテクスチャ総量の上限（一辺換算 px）
function textureCapSide() {

	if ( cfg.texMax > 0 ) return cfg.texMax;
	if ( cfg.texMax === 0 ) return Infinity;
	return Math.sqrt( budgetBytes() * TEX_CAP_SHARE / ( 4 * 4 / 3 ) ); // RGBA + ミップマップ

}

// このタイルのテクスチャを元の何倍の解像度で持つか（0〜1）。
// タイルの最も近い点で「画面の 1 画素あたり texq テクセル」になる解像度まで。それより細かく持っても見た目は変わらない。
// 近いタイルほど元の解像度が必要になり、十分近ければ 1（元のまま）になる。
// fallback: 子タイルに置き換えられる（置き換えられた）タイル
function wantedTextureFactor( info, tile, fallback ) {

	const total = Math.sqrt( info.texels ); // 元のテクスチャ総量（一辺換算 px）
	let side = Infinity;
	if ( cfg.texQuality > 0 ) {

		const d = tile.traversal?.distanceFromCamera;
		const pixelsPerMeter = renderer.domElement.height / ( 2 * Math.tan( THREE.MathUtils.degToRad( camera.fov ) / 2 ) ); // 距離 1m にある 1m が何画素か
		const quality = cfg.texQuality * auto.texScale;
		if ( info.texelSize > 0 ) {

			const distance = Math.max( Number.isFinite( d ) ? d : 0, TEX_NEAR_DISTANCE );
			side = total * quality * info.texelSize * pixelsPerMeter / distance;

		} else {

			// テクスチャの細かさを測れなかったタイルは、画面上の見かけの大きさ（直径）に合わせる
			tile.engineData.boundingVolume.getSphere( _texSphere );
			const diameter = 2 * _texSphere.radius;
			const distance = Math.max( Number.isFinite( d ) ? d : 0, diameter * 0.25 );
			side = quality * diameter * pixelsPerMeter / distance;

		}

		if ( fallback ) side = Math.min( side, TEX_FALLBACK_SIDE );
		side = Math.max( side, TEX_MIN_SIDE );

	}

	return Math.min( 1, side / total, textureCapSide() / total );

}

// 子タイルが揃うまでの代替として使われるタイルか（子で置き換える方式で、許容誤差を満たしておらず、子がある）
const isPlaceholder = ( tile, errorTarget ) => tile.refine === 'REPLACE' && tile.children.length > 0 && tile.traversal.error > errorTarget;

// タイルの全テクスチャを「元の factor 倍」の解像度にする。
// sources を渡すとそれを元画像に使う（解像度を上げるとき。渡さなければ今の画像を縮小する）。
// 戻り値は、縮小せずそのままテクスチャに採用した sources の画像
async function setTextureFactor( src, tile, model, factor, sources = null ) {

	const info = model.userData.tex;
	const adopted = new Set();
	await Promise.all( info.groups.map( async ( textures, i ) => {

		const [ w0, h0 ] = info.sizes[ i ];
		const width = Math.max( 1, Math.round( w0 * factor ) );
		const height = Math.max( 1, Math.round( h0 * factor ) );
		const live = textures[ 0 ].image; // いま Texture が持っている画像
		const source = sources ? sources[ i ] : live;
		let next = source;
		if ( source.width !== width || source.height !== height ) {

			// 元の画像（source）は縮小に回した時点で使えなくなる（ワーカーへ渡る）。それが Texture の持つ画像そのものなら、
			// 縮小が終わるまで 1×1 の仮の画像を持たせておく。GPU へ送り済みのテクスチャはそのまま描かれ続けるので見た目は変わらない。
			// 仮の画像が使われるのは、その間に GPU へ送り直しが起きた場合（解放済みの非表示タイルが再び表示された、など）だけ
			if ( source === live ) textures[ 0 ].image = getBlankImage();

			// 縮小できず画像が失われた場合も、仮の画像で代用する
			next = await resizeImage( source, width, height ).catch( () => null ) ?? getBlankImage();

		}

		if ( info.disposed ) { // 待っている間にタイルが破棄された

			if ( next !== source ) next.close?.();
			return;

		}

		if ( next === live ) return; // 寸法が同じで、差し替え不要

		// 寸法が変わるので GPU 側のテクスチャを作り直させる（確保済みの領域へ別寸法の画像は書き込めない）。
		// 同じ画像を共有する Texture は、同じフレーム内でまとめて破棄・差し替えする
		for ( const texture of textures ) texture.dispose();
		textures[ 0 ].image = next; // 画像は Source が持つので、共有している全 Texture に反映される
		for ( const texture of textures ) texture.needsUpdate = true;
		if ( next === source ) adopted.add( source );
		live?.close?.(); // 縮小に回した画像はすでに閉じられている（二重に閉じても害はない）

	} ) );

	if ( ! info.disposed ) {

		info.factor = factor;
		if ( tile.engineData.scene === model ) src.tiles.recalculateBytesUsed( tile ); // キャッシュの計上を更新
		requestRender();

	}

	return adopted;

}

// 解像度を上げる: タイルを取り直して元のテクスチャを得る（ブラウザの HTTP キャッシュが効けば再ダウンロードは起きない）
// bytes: この高解像度化で増える見込みのメモリ量（終わるまで「使用予定」として数えておく）
async function upgradeTextures( src, tile, model, factor, bytes = 0 ) {

	const info = model.userData.tex;
	info.busy = true;
	texStats.pending ++;
	texStats.pendingBytes += bytes;
	let images = [];
	let adopted = new Set();
	try {

		const url = info.url;
		const res = await fetch( url, src.tiles.fetchOptions );
		if ( ! res.ok ) throw new Error( `HTTP ${ res.status }` );
		const buffer = await res.arrayBuffer();
		net.refetchBytes += buffer.byteLength;
		const workingPath = url.replace( /[^/]*$/, '' );

		let fresh;
		if ( /\.b3dm$/i.test( new URL( url ).pathname ) ) {

			const loader = new B3DMLoader( src.tiles.manager );
			loader.workingPath = workingPath;
			loader.fetchOptions = src.tiles.fetchOptions;
			fresh = ( await loader.parse( buffer ) ).scene;

		} else {

			fresh = ( await src.tiles.manager.getHandler( 'path.glb' ).parseAsync( buffer, workingPath ) ).scene;

		}

		images = textureGroupsOf( fresh ).map( textures => textures[ 0 ].image );
		if ( images.length !== info.groups.length ) throw new Error( 'texture count mismatch' );
		if ( ! info.disposed ) {

			adopted = await setTextureFactor( src, tile, model, factor, images );
			texStats.upgrades ++;

		}

	} catch ( error ) {

		info.upgradeFailures = ( info.upgradeFailures ?? 0 ) + 1; // 2 回失敗したタイルは以後試さない
		texStats.failures ++;
		console.warn( `テクスチャの高解像度化に失敗: ${ tile.content.uri }`, error );

	} finally {

		for ( const image of images ) if ( ! adopted.has( image ) ) image.close?.();
		info.busy = false;
		texStats.pending --;
		texStats.pendingBytes -= bytes;

	}

}

// 0.5 秒ごとに全タイルを見て、解像度の上げ下げが必要なものを処理する
function manageTextures( now ) {

	const manage = cfg.texQuality > 0; // 0 のときは集計だけ行う

	// 上げ下げを繰り返さないよう、通常は大きく外れたものだけを変える。
	// メモリ不足で解像度を落とした直後（squeeze）は、少しでも大きすぎるものをすべて縮める
	const shrinkAt = auto.squeeze ? 0.9 : 0.4;
	let shrinkBudget = auto.squeeze ? 64 : 8; // 1 回に始める縮小の数
	let waiting = 0;
	let shownFull = 0;
	let shownReduced = 0;
	let nearest = null;
	const upgrades = [];
	for ( const src of sources ) {

		const errorTarget = src.tiles.errorTarget;
		src.tiles.forEachLoadedModel( ( model, tile ) => {

			const info = model.userData.tex;
			const t = tile.traversal;
			if ( ! info || info.disposed || ! t?.used ) return;

			const visible = src.tiles.visibleTiles.has( tile );
			if ( visible ) {

				if ( info.factor >= 0.95 ) shownFull ++; else shownReduced ++; // 5% 以内の差は原寸に数える
				if ( ! nearest || t.distanceFromCamera < nearest.distance ) nearest = { distance: t.distanceFromCamera, texelSize: info.texelSize, factor: info.factor };

			}

			if ( ! manage || info.busy ) return;

			// 子タイルに置き換えられた親（使用中だが末端ではない）は、代替表示用の解像度まで落とす
			const replaced = tile.refine === 'REPLACE' && ! t.isLeaf && now - info.hiddenSince > TEX_HIDDEN_GRACE;
			const wanted = wantedTextureFactor( info, tile, replaced );

			if ( wanted <= info.factor * shrinkAt ) {

				if ( shrinkBudget -- > 0 ) {

					info.busy = true;
					texStats.shrinks ++;
					texStats.resizing ++;
					setTextureFactor( src, tile, model, wanted ).finally( () => {

						info.busy = false;
						texStats.resizing --;

					} );

				}

				waiting ++;

			} else if ( info.factor < 1 && ( wanted >= info.factor * 1.6 || ( wanted === 1 && info.factor <= 0.8 ) )
				&& visible && ! isPlaceholder( tile, errorTarget ) && ( info.upgradeFailures ?? 0 ) < 2 ) {

				// 取り直しの回数を減らすため、上限（通常は元の解像度）の 6 割以上が必要なら一度で上限まで上げる
				const max = Math.min( 1, textureCapSide() / Math.sqrt( info.texels ) );
				upgrades.push( { src, tile, model, wanted: wanted >= 0.6 * max ? max : wanted, distance: t.distanceFromCamera } );

			}

		} );

	}

	Object.assign( texStats, { shownFull, shownReduced, nearest } );
	if ( ! manage ) return;
	if ( auto.squeeze && waiting === 0 ) {

		auto.squeeze = false; // 縮めるべきものはすべて処理を始めた
		auto.changedAt = now; // 効果を見てから次の判断をする

	}

	// 解像度を上げるのは、上げた後も予算に収まるときだけ（上げた分は、キャッシュ上限の検査を通らずに計上されるため）。
	// 収まらずに上げられない状態が続くときは、自動調整が全体の係数を下げて遠くのタイルから空ける
	let room = 0.95 * budgetBytes() - auto.usedBytes - texStats.pendingBytes;
	let blocked = false;
	if ( ! auto.squeeze ) {

		upgrades.sort( ( a, b ) => a.distance - b.distance ); // 近いタイルから
		for ( const u of upgrades ) {

			if ( texStats.pending >= TEX_MAX_UPGRADES ) break;
			const info = u.model.userData.tex;
			const bytes = info.countedTexels * ( u.wanted ** 2 - info.factor ** 2 ) * 4 * 4 / 3; // 計上が増える量（RGBA + ミップマップ）
			if ( bytes > room ) {

				blocked = true; // 近いタイルを飛ばして、遠いタイルを先に上げることはしない
				break;

			}

			room -= bytes;
			upgradeTextures( u.src, u.tile, u.model, u.wanted, bytes );

		}

	}

	auto.starved = blocked ? auto.starved + 1 : 0;

}

// 建物を地図の面（高さ 0）に揃える。
// 地図は平面なので、元の高さ（標高）のままだと建物が地図から浮く。建物ごと（バッチ ID ごと）に最下点を求め、その分だけ下げる
const FLAT_MARGIN = 5; // 境界ボリュームの高さに足す余裕(m)
const _toWorld = new THREE.Matrix4();
const _linear = new THREE.Matrix3();
const _up = new THREE.Vector3();

// 頂点座標を、直接書き換えられる形（32bit 浮動小数の独立した配列）で返す。そうでなければ変換して差し替える
function floatPositions( geometry ) {

	const position = geometry.getAttribute( 'position' );
	if ( position.isBufferAttribute && position.array instanceof Float32Array && ! position.normalized ) return position;

	const converted = new THREE.BufferAttribute( new Float32Array( position.count * 3 ), 3 );
	for ( let i = 0; i < position.count; i ++ ) converted.setXYZ( i, position.getX( i ), position.getY( i ), position.getZ( i ) );
	geometry.setAttribute( 'position', converted );
	return converted;

}

function flattenBuildings( model, tiles ) {

	model.updateMatrixWorld( true ); // この時点の matrixWorld は「タイル内の座標 → タイルセットの座標（ECEF）」
	const done = new Set(); // 複数のメッシュが同じ頂点データを共有することがある
	model.traverse( o => {

		if ( ! o.isMesh || ! o.geometry?.getAttribute( 'position' ) ) return;
		const position = floatPositions( o.geometry );
		if ( done.has( position ) ) return;
		done.add( position );

		const array = position.array;
		const count = position.count;
		prep.vertices += count;
		const ids = o.geometry.getAttribute( '_batchid' ); // なければタイル全体を 1 棟として扱う
		const idArray = ids?.isBufferAttribute && ! ids.normalized ? ids.array : null; // 通常の配列なら直接読む（頂点ごとの関数呼び出しを避ける）
		const idStride = ids?.itemSize ?? 1;
		const e = _toWorld.multiplyMatrices( tiles.group.matrix, o.matrixWorld ).elements; // タイル内の座標 → シーン座標

		// 1. 建物ごとの最下点（シーン座標の高さ）。同じ建物の頂点は連続して並ぶので、切り替わりのときだけ表を引く
		const lows = new Map();
		let run = NaN, low = Infinity;
		const flush = () => {

			if ( low < ( lows.get( run ) ?? Infinity ) ) lows.set( run, low );

		};

		for ( let i = 0, j = 0; i < count; i ++, j += 3 ) {

			const id = idArray ? idArray[ i * idStride ] : ids ? ids.getX( i ) : - 1;
			if ( id !== run ) {

				flush();
				run = id;
				low = Infinity;

			}

			const y = e[ 1 ] * array[ j ] + e[ 5 ] * array[ j + 1 ] + e[ 9 ] * array[ j + 2 ] + e[ 13 ];
			if ( y < low ) low = y;

		}

		flush();

		// 2. 最下点が高さ 0 に来るよう、建物ごとに下げる。_up は「シーンの上向きへ 1m」に相当するタイル内の座標での移動量
		_up.set( 0, 1, 0 ).applyMatrix3( _linear.setFromMatrix4( _toWorld ).invert() );
		let dx = 0, dy = 0, dz = 0;
		run = NaN;
		for ( let i = 0, j = 0; i < count; i ++, j += 3 ) {

			const id = idArray ? idArray[ i * idStride ] : ids ? ids.getX( i ) : - 1;
			if ( id !== run ) {

				run = id;
				const drop = lows.get( id );
				dx = drop * _up.x;
				dy = drop * _up.y;
				dz = drop * _up.z;

			}

			array[ j ] -= dx;
			array[ j + 1 ] -= dy;
			array[ j + 2 ] -= dz;

		}

		position.needsUpdate = true;
		o.geometry.boundingBox = null;
		o.geometry.boundingSphere = null;

	} );

}

// タイル読み込みの前後に挟む処理
function createPostProcessPlugin( src ) {

	const { tiles } = src;
	return {
		name: 'PLATEAU_POSTPROCESS',

		// 建物を地図の面に揃えると、タイルの境界ボリューム（元の高さのまま）から建物が外れる。
		// 視界の判定や距離の計算が狂わないよう、境界ボリュームも「高さ 0 から、元の高さの幅ぶん」に直しておく。
		// （タイル内の建物は最下点を 0 に揃えるので、高さの幅が元の幅を超えることはない）
		preprocessNode( tile ) {

			const region = tile.boundingVolume?.region; // [西, 南, 東, 北, 最低高さ, 最高高さ]
			if ( ! cfg.flat || ! region ) return;
			region[ 5 ] = region[ 5 ] - region[ 4 ] + FLAT_MARGIN;
			region[ 4 ] = 0;

		},

		// 受信量を数えるだけ。何も返さないので、解析そのものはライブラリ既定の処理が行う
		parseTile( content ) {

			if ( content?.byteLength ) net.bytes += content.byteLength;

		},

		// 読み込み直後の後処理（ライブラリがメモリ使用量を計上する前に走る）
		async processTileModel( model, tile ) {

			const t0 = performance.now();
			alignTile( model, tile, src ); // 地図上の正しい位置へ
			if ( cfg.flat ) flattenBuildings( model, tiles ); // 地図の面へ
			prep.tiles ++;
			prep.ms += performance.now() - t0;

			// glTF 既定の MeshStandardMaterial(PBR) は画素あたりの計算が重い。
			// 航空写真テクスチャの建物に PBR の効果は小さいので、計算の軽い Lambert に差し替える（?mat=standard で比較可）
			if ( cfg.lambert ) {

				const swapped = new Map();
				model.traverse( o => {

					const m = o.material;
					if ( ! o.isMesh || ! m?.isMeshStandardMaterial ) return;
					if ( ! swapped.has( m ) ) {

						swapped.set( m, new THREE.MeshLambertMaterial( {
							map: m.map, color: m.color, side: m.side, vertexColors: m.vertexColors, flatShading: m.flatShading,
							transparent: m.transparent, opacity: m.opacity, alphaTest: m.alphaTest,
						} ) );
						m.dispose();

					}

					o.material = swapped.get( m );

				} );

			}

			// テクスチャを、いまの見かけの大きさに合う解像度まで縮小する
			const groups = textureGroupsOf( model );
			if ( groups.length === 0 ) return;

			const anisotropy = Math.min( cfg.anisotropy, renderer.capabilities.getMaxAnisotropy() );
			if ( anisotropy > 1 ) for ( const textures of groups ) for ( const texture of textures ) texture.anisotropy = anisotropy;

			const sizes = groups.map( textures => [ textures[ 0 ].image.width, textures[ 0 ].image.height ] ); // 元の寸法
			const info = model.userData.tex = {
				groups, sizes, factor: 1, busy: false, disposed: false, hiddenSince: performance.now(),
				texels: sizes.reduce( ( total, [ w, h ] ) => total + w * h, 0 ),
				// キャッシュの計上と同じ数え方の画素数（ライブラリは、同じ画像を共有する Texture も 1 枚ずつ数える）
				countedTexels: sizes.reduce( ( total, [ w, h ], i ) => total + w * h * groups[ i ].length, 0 ),
				texelSize: measureTexelSize( model, groups ), // 元の細かさ(m/テクセル)
			};
			for ( const [ w, h ] of sizes ) texStats.maxSeen = Math.max( texStats.maxSeen, w, h );

			// いまの視点で使われていないタイルと、すぐ子タイルに置き換えられるタイルは代替表示用の解像度にする
			const t = tile.traversal;
			const fallback = ! t?.used || isPlaceholder( tile, tiles.errorTarget );
			const factor = wantedTextureFactor( info, tile, fallback );
			if ( factor < 1 ) {

				texStats.shrinks ++;
				await setTextureFactor( src, tile, model, factor );

			}

		},

		// ライブラリはタイルごとのサイズ見積もりを初回の値で固定するため、解像度を変えた分の差をここで補正する
		calculateBytesUsed( tile, model ) {

			return model ? MemoryUtils.estimateBytesUsed( model ) - ( tiles.calculateBytesUsed( tile, model ) ?? 0 ) : 0;

		},
	};

}

// ---------------------------------------------------------------------------
// タイル読み込み時の処理
// ---------------------------------------------------------------------------
function onModelLoaded( model, url ) {

	model.userData.url = url; // このタイルの配信元（建物選択の表示に使う）
	if ( model.userData.tex ) model.userData.tex.url = url; // 解像度を上げるときに取り直す先

	// b3dm のバッチテーブルにある `_lod`（建物ごとの LOD）を数えておく
	const lods = model.batchTable?.getPropertyArray( '_lod' );
	if ( lods ) {

		let lod2 = 0;
		for ( let i = 0; i < lods.length; i ++ ) if ( Number( lods[ i ] ) >= 2 ) lod2 ++;
		model.userData.lodCount = [ lods.length - lod2, lod2 ];

	}

	if ( state.lodColors ) setLodColors( model, true );

}

function onVisibilityChange( model, visible ) {

	requestRender();
	if ( visible && model ) markSelected( model ); // 選択中の建物が、別の細かさのタイルに切り替わっても強調を続ける
	const tex = model?.userData.tex;
	if ( tex ) tex.hiddenSince = visible ? Infinity : performance.now();
	const c = model?.userData.lodCount;
	if ( ! c || visible === counted.has( model ) ) return;

	const sign = visible ? 1 : - 1;
	lodVisible[ 0 ] += sign * c[ 0 ];
	lodVisible[ 1 ] += sign * c[ 1 ];
	if ( visible ) counted.add( model ); else counted.delete( model );

}

// LOD 色分け（確認用）: 建物ごとの `_lod` を頂点カラーに焼いて、テクスチャの代わりに表示する
const lodMaterial = new THREE.MeshLambertMaterial( { vertexColors: true } );
const LOD_COLORS = [ new THREE.Color( 0x7d9ac4 ), new THREE.Color( 0xf27d2e ) ]; // LOD1=青灰, LOD2=橙

function setLodColors( model, on ) {

	const lods = model.batchTable?.getPropertyArray( '_lod' );
	if ( ! lods ) return;

	model.traverse( o => {

		if ( ! o.isMesh ) return;
		const geometry = o.geometry;
		const ids = geometry.getAttribute( '_batchid' );
		const u = o.userData;
		if ( ! ids ) return;

		if ( on ) {

			if ( ! u.lodColor ) {

				const array = new Float32Array( ids.count * 3 );
				for ( let i = 0; i < ids.count; i ++ ) {

					LOD_COLORS[ Number( lods[ ids.getX( i ) ] ) >= 2 ? 1 : 0 ].toArray( array, i * 3 );

				}

				u.lodColor = new THREE.BufferAttribute( array, 3 );
				u.baseColor = geometry.getAttribute( 'color' ) ?? null;
				u.baseMaterial = o.material;
				u.lodMaterial = lodMaterial.clone();

			}

			geometry.setAttribute( 'color', u.lodColor );
			o.material = u.lodMaterial;

		} else if ( u.lodColor ) {

			if ( u.baseColor ) geometry.setAttribute( 'color', u.baseColor ); else geometry.deleteAttribute( 'color' );
			o.material = u.baseMaterial;

		}

	} );

}

function toggleLodColors() {

	state.lodColors = ! state.lodColors;
	for ( const src of sources ) src.tiles.forEachLoadedModel( model => setLodColors( model, state.lodColors ) );
	requestRender();

}

// ---------------------------------------------------------------------------
// 計測: 注視点のまわりを 1 周しながら連続描画し、フレーム時間を集計する
// ---------------------------------------------------------------------------
const bench = { active: false, start: 0, bearing: 0, duration: cfg.benchSeconds * 1000, dts: [], cpu: [], result: '' };

function startBenchmark() {

	if ( bench.active ) return;
	Object.assign( bench, { active: true, start: performance.now(), bearing: map.getBearing(), dts: [], cpu: [], result: '' } );
	requestAnimationFrame( stepBenchmark );

}

function stepBenchmark( now ) {

	const t = ( now - bench.start ) / bench.duration;
	if ( t < 1 ) {

		map.setBearing( bench.bearing + 360 * t ); // 視点が変わるので、地図ごと描き直される
		requestAnimationFrame( stepBenchmark );
		return;

	}

	map.setBearing( bench.bearing );
	const dts = bench.dts.slice( 1 ).sort( ( a, b ) => b - a ); // 先頭フレームは除く
	const mean = a => a.reduce( ( s, v ) => s + v, 0 ) / Math.max( a.length, 1 );
	const worst = dts.slice( 0, Math.max( 1, Math.round( dts.length * 0.01 ) ) );
	bench.result = `計測 ${ cfg.benchSeconds }s: 平均 ${ ( 1000 / mean( dts ) ).toFixed( 1 ) }fps / 1%low ${ ( 1000 / mean( worst ) ).toFixed( 1 ) }fps`
		+ ` / 最大 ${ ( dts[ 0 ] ?? 0 ).toFixed( 0 ) }ms / JS ${ mean( bench.cpu ).toFixed( 1 ) }ms`;
	console.log( bench.result );
	bench.active = false;

}

// ---------------------------------------------------------------------------
// 建物選択モード: 建物をタップ（クリック）すると、その建物の ID と属性を左下に出す。差し替える建物を指定するための確認用
// ---------------------------------------------------------------------------
const pickEl = document.getElementById( 'pick' );
const pickIdEl = document.getElementById( 'pick-id' );
const pickSubEl = document.getElementById( 'pick-sub' );
const pickCopyEl = document.getElementById( 'pick-copy' );
const PICK_HINT = `建物選択モード: 建物を${ coarse ? 'タップ' : 'クリック' }して選択`;

// 建物 ID が入っているバッチテーブルの項目を探す。PLATEAU の配信データでは gml_id（CityGML の gml:id）。
// 見つからなければ、それらしい名前（…id で終わる）の文字列の項目を使う
function findIdKey( attributes ) {

	if ( typeof attributes.gml_id === 'string' ) return 'gml_id';
	return Object.keys( attributes ).find( key => /(^|[_:.])(gml[_:]?)?id$/i.test( key ) && typeof attributes[ key ] === 'string' && attributes[ key ] !== '' ) ?? null;

}

// active: モード中か / picked: 選んだ建物の情報（なければ null）/ marks: モデル（タイル）→ そのタイルに付けた強調表示のメッシュ
const selection = { active: false, picked: null, marks: new Map() };
const raycaster = new THREE.Raycaster();
const highlightMaterial = new THREE.MeshBasicMaterial( {
	color: 0xff8a1f, transparent: true, opacity: 0.6, depthWrite: false,
	polygonOffset: true, polygonOffsetFactor: - 2, polygonOffsetUnits: - 2, // 元の面と同じ位置に重ねるので、少し手前に寄せる
} );
const _ndc = new THREE.Vector2();
const _corner = new THREE.Vector3();
const _extent = new THREE.Box3();

// モデル（タイル 1 枚）の中の、バッチ番号 batchId の建物に強調表示を重ねる。extent を渡すと、その建物の範囲（シーン座標）を足し込む
function markBuilding( model, batchId, extent = null ) {

	const meshes = [];
	const targets = [];
	model.traverse( o => {

		if ( o.isMesh && ! o.userData.highlight && o.geometry.getAttribute( '_batchid' ) ) targets.push( o );

	} );

	for ( const o of targets ) {

		// この建物の三角形だけを抜き出して、別のメッシュにする（頂点は写しを持つ。元のタイルの後始末と切り離すため）
		const position = o.geometry.getAttribute( 'position' );
		const ids = o.geometry.getAttribute( '_batchid' );
		const index = o.geometry.index;
		const count = index ? index.count : position.count;
		const points = [];
		for ( let i = 0; i < count; i += 3 ) {

			const a = index ? index.getX( i ) : i;
			if ( ids.getX( a ) !== batchId ) continue;
			for ( let k = 0; k < 3; k ++ ) {

				const v = index ? index.getX( i + k ) : i + k;
				points.push( position.getX( v ), position.getY( v ), position.getZ( v ) );

			}

		}

		if ( points.length === 0 ) continue;
		const geometry = new THREE.BufferGeometry();
		geometry.setAttribute( 'position', new THREE.Float32BufferAttribute( points, 3 ) );
		const mesh = new THREE.Mesh( geometry, highlightMaterial );
		mesh.userData.highlight = true;
		mesh.raycast = () => {}; // 選択の当たり判定には使わない
		o.add( mesh );
		mesh.updateMatrixWorld( true ); // タイルのグループは、子の位置を毎フレームは更新しない
		meshes.push( mesh );

		if ( extent ) {

			for ( let i = 0; i < points.length; i += 3 ) extent.expandByPoint( _corner.set( points[ i ], points[ i + 1 ], points[ i + 2 ] ).applyMatrix4( o.matrixWorld ) );

		}

	}

	return meshes;

}

// 選択中の建物がこのモデルにも入っていれば、強調表示を付ける（同じ建物が、細かさの違う複数のタイルに入っている）
function markSelected( model ) {

	const picked = selection.picked;
	if ( ! picked || picked.id === null || selection.marks.has( model ) ) return;

	const ids = model.batchTable?.getPropertyArray( picked.idKey );
	const batchId = ids ? Array.prototype.indexOf.call( ids, picked.id ) : - 1;
	selection.marks.set( model, batchId >= 0 ? markBuilding( model, batchId ) : [] ); // 入っていないことも覚えておく（探し直さない）

}

function forgetMarks( model ) {

	for ( const mesh of selection.marks.get( model ) ?? [] ) {

		mesh.removeFromParent();
		mesh.geometry.dispose();

	}

	selection.marks.delete( model );

}

function clearSelection() {

	for ( const model of [ ...selection.marks.keys() ] ) forgetMarks( model );
	selection.picked = null;
	showPicked();
	requestRender();

}

// 画面上の位置（地図の左上からの CSS ピクセル）にある建物を選ぶ。建物がなければ選択を外す
function pickBuilding( point ) {

	_ndc.set( point.x / canvas.clientWidth * 2 - 1, 1 - point.y / canvas.clientHeight * 2 );
	raycaster.setFromCamera( _ndc, camera );
	const hits = [];
	for ( const src of sources ) {

		// 表示中のタイルだけを対象にする（グループの子 = 表示中のタイル）
		for ( const model of src.tiles.group.children ) raycaster.intersectObject( model, true, hits );

	}

	hits.sort( ( a, b ) => a.distance - b.distance );
	const hit = hits[ 0 ];
	clearSelection();
	if ( ! hit ) return null;

	let model = hit.object;
	while ( model.parent && ! model.parent.isTilesGroup ) model = model.parent;
	const src = sources.find( s => s.tiles.group === model.parent );
	const ids = hit.object.geometry.getAttribute( '_batchid' );
	const batchId = ids ? ids.getX( hit.face.a ) : - 1;

	let attributes = {};
	try {

		if ( batchId >= 0 && model.batchTable ) attributes = model.batchTable.getDataFromId( batchId );

	} catch { /* バッチテーブルと頂点の番号が合わないデータ。属性なしで続ける */ }

	const idKey = findIdKey( attributes );
	const id = idKey ? attributes[ idKey ] : null;
	_extent.makeEmpty();
	selection.marks.set( model, batchId >= 0 ? markBuilding( model, batchId, _extent ) : [] );
	if ( _extent.isEmpty() ) _extent.expandByPoint( hit.point );

	const center = worldToLngLat( ( _extent.min.x + _extent.max.x ) / 2, ( _extent.min.z + _extent.max.z ) / 2 );
	selection.picked = {
		id, idKey, batchId, attributes,
		source: src?.name ?? '', url: model.userData.url ?? '',
		lat: center.lat, lng: center.lng,
		height: _extent.max.y - _extent.min.y, width: _extent.max.x - _extent.min.x, depth: _extent.max.z - _extent.min.z, // m（東西 = width、南北 = depth）
	};

	// 同じ建物を含む、ほかの表示中のタイルにも付ける
	for ( const s of sources ) for ( const other of s.tiles.group.children ) markSelected( other );

	showPicked();
	requestRender();
	return selection.picked;

}

// 属性のうち、画面に出すもの（文字列か数値で、空でないもの）。名前・用途・高さ・階数らしい項目を先に
function listAttributes( attributes ) {

	const order = key => /name|名称/i.test( key ) ? 0 : /usage|用途|class|分類/i.test( key ) ? 1 : /height|高さ|storey|階/i.test( key ) ? 2 : 3;
	return Object.entries( attributes )
		.filter( ( [ key, value ] ) => key !== selection.picked?.idKey && ( typeof value === 'number' || ( typeof value === 'string' && value !== '' ) ) )
		.sort( ( a, b ) => order( a[ 0 ] ) - order( b[ 0 ] ) );

}

const clip = ( value, length ) => {

	const text = String( value );
	return text.length > length ? text.slice( 0, length ) + '…' : text;

};

function showPicked() {

	const p = selection.picked;
	pickCopyEl.hidden = ! p;
	if ( ! p ) {

		pickIdEl.textContent = PICK_HINT;
		pickSubEl.textContent = '';
		return;

	}

	pickIdEl.textContent = p.id ?? `ID なし（タイル内の番号 ${ p.batchId }）`;
	pickSubEl.textContent = [
		`${ p.source }`, `高さ ${ p.height.toFixed( 1 ) }m`, `${ p.lat.toFixed( 5 ) }, ${ p.lng.toFixed( 5 ) }`,
		...listAttributes( p.attributes ).slice( 0, 6 ).map( ( [ key, value ] ) => `${ key }: ${ clip( value, 28 ) }` ),
	].join( ' ／ ' );

}

// コピーする内容: 建物を取り違えないための一式（ID・タイルの配信元・位置・大きさ・属性・このときの視点）
function pickedText() {

	const p = selection.picked;
	if ( ! p ) return '';
	return [
		`建物ID: ${ p.id ?? `なし（タイル内の番号 ${ p.batchId }）` }`,
		`タイルセット: ${ p.source } / ${ cfg.lod } ${ cfg.year }`,
		`タイル: ${ p.url }`,
		`中心: ${ p.lat.toFixed( 6 ) }, ${ p.lng.toFixed( 6 ) }`,
		`大きさ: 高さ ${ p.height.toFixed( 1 ) }m / 東西 ${ p.width.toFixed( 1 ) }m / 南北 ${ p.depth.toFixed( 1 ) }m`,
		`属性: ${ listAttributes( p.attributes ).map( ( [ key, value ] ) => `${ key }=${ clip( value, 300 ) }` ).join( '; ' ) || 'なし' }`,
		`視点: ${ location.href }`,
	].join( '\n' );

}

async function copyPicked() {

	const text = pickedText();
	let ok = false;
	try {

		await navigator.clipboard.writeText( text );
		ok = true;

	} catch {

		// クリップボード API が使えない環境（http で開いた場合など）: 一時的な入力欄を選択してコピーする
		const area = document.createElement( 'textarea' );
		area.value = text;
		area.style.cssText = 'position: fixed; left: 0; top: 0; opacity: 0;';
		document.body.appendChild( area );
		area.select();
		try { ok = document.execCommand( 'copy' ); } catch { ok = false; }
		area.remove();

	}

	pickCopyEl.textContent = ok ? 'コピーしました' : 'コピーできません';
	setTimeout( () => { pickCopyEl.textContent = 'コピー'; }, 1500 );

}

let pickButton = null; // 情報パネルの「建物選択」ボタン（あとで作る）

function setPickMode( active ) {

	selection.active = active;
	pickEl.hidden = ! active;
	map.getContainer().classList.toggle( 'picking', active );
	pickButton?.classList.toggle( 'on', active );
	if ( active ) setPanelOpen( false ); // パネルが地図を覆っていると建物を押せないので、閉じる
	clearSelection();

}

map.on( 'click', e => {

	if ( selection.active ) pickBuilding( e.point );

} );
pickCopyEl.addEventListener( 'click', copyPicked );
document.getElementById( 'pick-end' ).addEventListener( 'click', () => setPickMode( false ) );

// ---------------------------------------------------------------------------
// HUD
// ---------------------------------------------------------------------------
// 情報パネルの出し入れ。閉じている間も数値は更新し続ける（開いた時点で最新の値が出る。更新の負荷はごく小さい）。
// 閉じている間にエラーや注意が出たら、ボタンに「!」を付けて知らせる。開いて一度見たものには付けない
let seenAlert = '';
const currentAlert = () => state.lastError || state.notice ? `${ state.lastError }\n${ state.notice }` : '';

function updateAlert() {

	const alert = currentAlert();
	if ( ! panelEl.hidden ) seenAlert = alert;
	toggleEl.classList.toggle( 'alert', panelEl.hidden && alert !== '' && alert !== seenAlert );

}

function setPanelOpen( open ) {

	panelEl.hidden = ! open;
	toggleEl.classList.toggle( 'on', open );
	toggleEl.setAttribute( 'aria-expanded', String( open ) );
	updateAlert();

}

toggleEl.addEventListener( 'click', () => setPanelOpen( panelEl.hidden ) );
setPanelOpen( cfg.panel );

// 地図のラベル（地名・駅・道路名など）をまとめて出し入れする
function toggleLabels() {

	state.labels = ! state.labels;
	for ( const layer of map.getStyle()?.layers ?? [] ) {

		if ( layer.type === 'symbol' ) map.setLayoutProperty( layer.id, 'visibility', state.labels ? 'visible' : 'none' );

	}

}

function addButton( label, onClick, isOn ) {

	const button = document.createElement( 'button' );
	button.textContent = label;
	button.addEventListener( 'click', () => {

		onClick();
		if ( isOn ) button.classList.toggle( 'on', isOn() );

	} );
	if ( isOn ) button.classList.toggle( 'on', isOn() );
	barEl.appendChild( button );
	return button;

}

for ( const src of sources ) addButton( src.name, () => focus( src ) );
if ( cfg.urls.length === 0 ) {

	addButton( `テクスチャ: ${ cfg.texture ? 'ON' : 'OFF' }`, () => {

		q.set( 'tex', cfg.texture ? '0' : '1' );
		location.search = q.toString(); // 別のタイルセットになるため読み込み直す

	} );

}

if ( cfg.mapStyle !== 'none' && cfg.labels ) addButton( 'ラベル', toggleLabels, () => state.labels );
pickButton = addButton( '建物選択', () => setPickMode( ! selection.active ), () => selection.active );
addButton( 'LOD色分け', toggleLodColors, () => state.lodColors );
addButton( `計測(${ cfg.benchSeconds }秒)`, startBenchmark );
addButton( '数値', () => {

	hudEl.hidden = ! hudEl.hidden; // 画面の狭い端末用に数値表示を畳む

}, () => ! hudEl.hidden );

const frameTimes = [];
const info = { calls: 0, triangles: 0, js: 0, mainMatrix: null };
const fmt = n => Math.round( n ).toLocaleString( 'ja-JP' );
const sum = fn => sources.reduce( ( s, src ) => s + fn( src ), 0 );

// ---------------------------------------------------------------------------
// メモリ予算に合わせた自動調整
// キャッシュ上限はハードキャップなので、視界に必要なタイルが入り切らないと読み込みが止まり、
// 粗いタイル（大きな建物だけ）が表示されたままになる。溢れている間は、まずテクスチャの解像度を落とし、
// それでも足りなければ許容誤差(err)を引き上げて必要なタイル数を減らす。余裕ができたら逆の順で戻す
// ---------------------------------------------------------------------------
const MAX_ERROR = 512;
const RELAX_WAIT = 2500; // 戻す前に様子を見る時間(ms)
const auto = {
	errScale: 1, // err に掛ける倍率（1 以上）
	texScale: 1, // テクスチャ解像度に掛ける倍率（TEX_SCALE_MIN〜1）
	squeeze: false, // texScale を下げた分の縮小が行き渡るまで true
	changedAt: 0,
	usedBytes: 0, // 使用中タイルの合計サイズ
	texBytes: 0, // うちテクスチャの分
	starved: 0, // 近くのタイルの解像度を上げたいのに予算の空きがない状態が続いている回数（0.5 秒ごと）
	errTrial: false, // err を戻して様子を見ている間 true
	errGood: 1, // 戻す前の（収まっていた）倍率
	errFloor: 0, // 戻したら溢れた倍率。視点が変わるまで、これ以下には戻さない
};
const _lastView = new THREE.Matrix4();

// いまの視点で使われているタイルの合計サイズと、そのうちテクスチャの分（キャッシュに残っているだけのタイルは含めない）
function measureUsedBytes() {

	let bytes = 0;
	let texBytes = 0;
	for ( const tile of lruCache.usedSet ) {

		bytes += lruCache.getMemoryUsage( tile );
		const info = tile.engineData?.scene?.userData.tex;
		if ( info ) texBytes += info.texels * info.factor ** 2 * 4 * 4 / 3; // RGBA + ミップマップ

	}

	auto.usedBytes = bytes;
	auto.texBytes = texBytes;
	return bytes;

}

function setErrorScale( scale, now ) {

	auto.errScale = THREE.MathUtils.clamp( scale, 1, MAX_ERROR / cfg.errorTarget );
	auto.changedAt = now;
	for ( const src of sources ) src.tiles.errorTarget = cfg.errorTarget * auto.errScale;

}

function setTextureScale( scale, now ) {

	if ( scale < auto.texScale ) auto.squeeze = true; // 読み込み済みのタイルも縮める（manageTextures）
	auto.texScale = THREE.MathUtils.clamp( scale, TEX_SCALE_MIN, 1 );
	auto.changedAt = now;

}

function adaptDetail( now ) {

	const used = measureUsedBytes();
	const refused = sum( s => s.tiles.stats.refused );
	if ( cfg.autoDetail ) adjustQuality( now, used, refused );

	// カメラが止まっている間はライブラリがタイルの再評価を省略する。満杯や読み込み待ちが残っている間、
	// あるいは設定を変えた直後は、空きができしだい読み込みを再開できるよう再評価を促す
	if ( refused > 0 || lruCache.isFull() || auto.changedAt === now ) {

		for ( const src of sources ) src.tiles.dispatchEvent( { type: 'needs-update' } );

	}

}

function adjustQuality( now, used, refused ) {

	const budget = budgetBytes();
	if ( auto.squeeze || texStats.resizing > 0 ) return; // 縮小の結果が出るまでは次の判断をしない

	// 一時的に広げたキャッシュの上限（下の「これ以上落とせない」場合）は、予算に収まるようになったら戻す
	if ( lruCache.maxBytesSize > budget && refused === 0 && used < 0.9 * budget ) {

		lruCache.maxBytesSize = budget;
		auto.changedAt = now;

	}

	// 視点が変われば必要なタイルも変わるので、「戻したら溢れた」という記録は捨てる
	if ( ! _lastView.equals( camera.matrixWorld ) ) {

		_lastView.copy( camera.matrixWorld );
		auto.errTrial = false;
		auto.errFloor = 0;

	}

	const pending = sum( s => s.tiles.stats.downloading + s.tiles.stats.parsing + s.tiles.stats.queued );
	const perTile = lruCache.cachedBytes / Math.max( sum( s => s.tiles.stats.loaded ), 1 ); // 読み込み済みタイルの平均サイズ
	const texturesHelp = cfg.texQuality > 0 && auto.texScale > TEX_SCALE_MIN && auto.texBytes > 0.1 * used; // テクスチャの占める分が小さければ、下げても効かない

	if ( refused > 0 ) {

		// 読み込めずにいるタイルがある。使用中のタイルだけで予算を使い切っているなら品質を落とす
		if ( used <= 0.85 * budget || now - auto.changedAt < 800 ) return;

		// メモリはテクスチャ解像度の 2 乗に比例し、必要タイル数は err の 2 乗におおよそ反比例するので、超過率の平方根だけ動かす
		const over = ( used + refused * perTile ) / budget;
		const step = THREE.MathUtils.clamp( Math.sqrt( over ), 1.15, 2 );
		if ( texturesHelp ) {

			setTextureScale( auto.texScale / step, now ); // まずテクスチャ（建物の密度を保つ）

		} else if ( auto.errTrial ) {

			// err を戻した結果溢れた: 戻す前の値に復帰する。同じ上げ下げを繰り返さないよう、溢れた値を覚えておく
			auto.errFloor = auto.errScale;
			auto.errTrial = false;
			setErrorScale( auto.errGood, now );

		} else if ( auto.errScale < MAX_ERROR / cfg.errorTarget ) {

			setErrorScale( auto.errScale * step, now );

		} else {

			// これ以上落とせない。細かいタイルが予算を埋めたまま、代わりになる粗いタイルが入れずにいる
			// （ライブラリは、代わりのタイルを読み終えるまで、いまあるタイルを手放さない）。このままでは何も進まないので、
			// 粗いタイルが入るまでキャッシュの上限を広げる。読み終えれば細かいタイルは解放され、上限は元に戻る
			lruCache.maxBytesSize *= 1.25;
			auto.changedAt = now;

		}

	} else if ( pending > 0 && texturesHelp && used > 0.5 * budget && used + pending * perTile > budget && now - auto.changedAt > 800 ) {

		// 読み込み待ちのタイルが入り切らない見込み。満杯になる前に解像度を下げておく
		// （満杯になってからだと、読み込み済みのタイルの縮め直しと、読み込んだタイルの破棄が増える）
		setTextureScale( auto.texScale / THREE.MathUtils.clamp( Math.sqrt( ( used + pending * perTile ) / budget ), 1.15, 2 ), now );

	} else if ( auto.starved >= 4 && auto.texScale > TEX_SCALE_MIN && now - auto.changedAt > 800 ) {

		// 表示中のタイルの解像度を上げたいが、予算に空きがない。全体の係数を一段下げる。
		// 近いタイルほど元の解像度まで余裕があるので、遠くのタイルから縮んで空きができる
		setTextureScale( auto.texScale / 1.15, now );

	} else if ( pending + texStats.pending === 0 && now - auto.changedAt > RELAX_WAIT ) {

		auto.errTrial = false; // 戻した値で収まった

		// 余裕があれば、詳細度 → テクスチャ解像度の順で戻す。
		// 詳細度は、溢れたら元に戻して覚える仕組みがあるので早めに試す（前に溢れた値がある場合は、そこまでの中間。差が 5% を切ったら打ち切る）
		if ( auto.errScale > 1 && used < 0.8 * budget ) {

			const step = THREE.MathUtils.clamp( Math.sqrt( 0.85 * budget / Math.max( used, 1 ) ), 1.05, 2 );
			const target = Math.max( auto.errScale / step, Math.sqrt( auto.errFloor * auto.errScale ), 1 );
			if ( target < auto.errScale * 0.95 ) {

				auto.errTrial = true;
				auto.errGood = auto.errScale;
				setErrorScale( target, now );
				return;

			}

		}

		// テクスチャを戻すと高解像度化（タイルの取り直し）が走るので、余裕が大きいときだけにする
		if ( auto.texScale < 1 && used < 0.6 * budget ) {

			setTextureScale( auto.texScale * THREE.MathUtils.clamp( Math.sqrt( 0.8 * budget / Math.max( used, 1 ) ), 1.05, 2 ), now );

		}

	}

}

// 最も近い表示中タイルの、元データの細かさと現在の細かさ。両者が同じなら、それ以上は元データの限界
const fmtCm = meters => ( meters * 100 ).toFixed( meters < 0.1 ? 1 : 0 );
function nearestText() {

	const n = texStats.nearest;
	if ( ! n ) return '';
	if ( ! ( n.texelSize > 0 ) ) return `  最寄りタイル: 元の×${ n.factor.toFixed( 2 ) }`;
	return `  最寄りタイル: 元データ${ fmtCm( n.texelSize ) }cm/テクセル → 表示${ fmtCm( n.texelSize / n.factor ) }cm`;

}

function updateHud( now ) {

	while ( frameTimes.length > 0 && now - frameTimes[ 0 ] > 1000 ) frameTimes.shift();
	const fps = frameTimes.length;
	const mem = renderer.info.memory;
	const err = auto.errScale > 1 ? `${ cfg.errorTarget }→${ Math.round( cfg.errorTarget * auto.errScale ) }px(自動)` : `${ cfg.errorTarget }px`;
	const shownBytes = sum( s => {

		let bytes = 0;
		for ( const tile of s.tiles.visibleTiles ) bytes += lruCache.getMemoryUsage( tile );
		return bytes;

	} );
	const lines = [
		`${ sources.map( s => s.name ).join( '+' ) }  ${ cfg.urls.length ? 'url指定' : `${ cfg.lod } ${ cfg.year } tex:${ cfg.texture ? 'on' : 'off' }` }`,
		`描画 ${ fps > 1 ? `${ fps }fps` : '待機中' }  JS ${ info.js.toFixed( 1 ) }ms  draw ${ fmt( info.calls ) }  tri ${ fmt( info.triangles ) }`,
		`タイル 表示${ fmt( sum( s => s.tiles.stats.visible ) ) } 読込済${ fmt( sum( s => s.tiles.stats.loaded ) ) }`
			+ ` DL中${ fmt( sum( s => s.tiles.stats.downloading + s.tiles.stats.parsing ) ) } 拒否${ fmt( sum( s => s.tiles.stats.refused ) ) } 失敗${ fmt( sum( s => s.tiles.stats.failed ) ) }`,
		`受信 ${ fmt( net.bytes / MB ) }MB${ net.refetchBytes ? `（ほかに再取得 ${ fmt( net.refetchBytes / MB ) }MB）` : '' }`,
		`メモリ 表示分${ fmt( shownBytes / MB ) } / 使用中${ fmt( auto.usedBytes / MB ) }(うちテクスチャ${ fmt( auto.texBytes / MB ) }) / cache${ fmt( lruCache.cachedBytes / MB ) } / 予算${ fmt( budgetBytes() / MB ) }MB`
			+ ( lruCache.maxBytesSize > budgetBytes() ? `（不足。一時的に ${ fmt( lruCache.maxBytesSize / MB ) }MB まで使用）` : '' ) + ( lruCache.isFull() ? ' 満杯' : '' ),
		`建物(表示中) LOD2 ${ fmt( lodVisible[ 1 ] ) } / LOD1 ${ fmt( lodVisible[ 0 ] ) }  geo ${ fmt( mem.geometries ) } tex ${ fmt( mem.textures ) }`,
		`テクスチャ 表示中: 原寸${ fmt( texStats.shownFull ) } / 縮小${ fmt( texStats.shownReduced ) }${ nearestText() }`,
		`テクスチャ処理 元の最大${ texStats.maxSeen }px  縮小${ fmt( texStats.shrinks ) }回  高解像度化${ fmt( texStats.upgrades ) }回`
			+ ( texStats.pending || texStats.failures ? `(処理中${ texStats.pending } 失敗${ texStats.failures })` : '' )
			+ ( auto.texScale < 1 ? `  解像度×${ auto.texScale.toFixed( 2 ) }(自動)` : '' ),
		`err ${ err }  dpr ${ map.getPixelRatio() }  mat ${ cfg.lambert ? 'lambert' : 'standard' }`,
	];
	if ( bench.active ) lines.push( `計測中… ${ ( ( now - bench.start ) / 1000 ).toFixed( 1 ) }/${ cfg.benchSeconds }s` );
	if ( bench.result ) lines.push( bench.result );
	if ( state.lastError ) lines.push( `読込エラー: ${ state.lastError }` );
	if ( state.notice ) lines.push( state.notice );
	hudEl.textContent = lines.join( '\n' );

	updateAlert();

}

// ---------------------------------------------------------------------------
// 建物レイヤー: 地図が 1 フレーム描くたびに、地図から呼ばれる
// ---------------------------------------------------------------------------
let lastFrameAt = 0;
let resolutionKey = '';

const buildingsLayer = {
	id: BUILDINGS_LAYER_ID,
	type: 'custom',
	renderingMode: '3d', // 地図とデプスバッファを共有する

	render( gl, args ) {

		const t0 = performance.now();
		syncCamera( args.defaultProjectionData.mainMatrix );

		// 許容誤差(err)は描画解像度の画素で測る
		const key = `${ canvas.width }x${ canvas.height }`;
		if ( key !== resolutionKey ) {

			resolutionKey = key;
			for ( const src of sources ) src.tiles.setResolution( camera, canvas.width, canvas.height );

		}

		// タイルの取捨選択。UpdateOnChangePlugin により、変化がなければ内部で即リターンする
		for ( const src of sources ) src.tiles.update();

		renderer.resetState(); // 地図が変えた GL の状態を three.js 側に取り直させる
		renderer.setViewport( 0, 0, canvas.width, canvas.height );
		renderer.render( scene, camera );
		renderer.resetState();
		gl.pixelStorei( gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.BROWSER_DEFAULT_WEBGL ); // 地図側が管理していない設定を既定値へ戻す

		info.mainMatrix = args.defaultProjectionData.mainMatrix; // 確認用（コンソール・試験から参照する）
		info.js = performance.now() - t0;
		info.calls = renderer.info.render.calls;
		info.triangles = renderer.info.render.triangles;
		frameTimes.push( t0 );
		if ( bench.active ) {

			bench.dts.push( t0 - lastFrameAt );
			bench.cpu.push( info.js );

		}

		lastFrameAt = t0;

	},
};

// 0.5 秒ごとの処理（描画とは独立）
setInterval( () => {

	const now = performance.now();
	adaptDetail( now );
	manageTextures( now );
	updateHud( now );

}, 500 );

// GPU メモリが足りなくなると、ブラウザが WebGL コンテキストを破棄することがある（画面が真っ白になる）
canvas.addEventListener( 'webglcontextlost', () => {

	state.notice = 'WebGL コンテキストが失われました（GPU メモリ不足の可能性）。cache を下げて読み込み直してください';

} );

// コンソールからの調整・確認用
window.viewer = {
	cfg, map, sources, scene, camera, renderer, lruCache, auto, texStats, net, prep, info, dracoLoader, ktx2Loader,
	focus, lookFrom, worldToLngLat, lngLatToWorld, flattenBuildings, setPanelOpen, setPickMode, pickBuilding, pickedText, selection,
	toggleLabels, toggleLodColors, startBenchmark, estimateBytes: MemoryUtils.estimateBytesUsed,
};
