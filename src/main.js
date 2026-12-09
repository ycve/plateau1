// PLATEAU LOD2 建築物モデルの最小ビューア
// 構成: three.js (WebGLRenderer) + 3d-tiles-renderer。軽さに効く設定と、その効果を測るための計測表示だけを入れている。
import * as THREE from 'three';
import { MapControls } from 'three/addons/controls/MapControls.js';
import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js';
import { KTX2Loader } from 'three/addons/loaders/KTX2Loader.js';
import { TilesRenderer, B3DMLoader, MemoryUtils, WGS84_ELLIPSOID } from '3d-tiles-renderer';
import { GLTFExtensionsPlugin, UnloadTilesPlugin, UpdateOnChangePlugin } from '3d-tiles-renderer/plugins';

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
	ground: q.get( 'ground' ) !== '0',
	benchSeconds: num( 'bench', 10 ),
};

const WARD_NAMES = { 13101: '千代田区', 13116: '豊島区' };

// 公式データカタログ API の複合 tileset.json: <地域>-<種別>-<LOD>[-notexture]-<年度>
const specUrl = code => `${ cfg.api }/${ code }-bldg-${ cfg.lod }${ cfg.texture ? '' : '-notexture' }-${ cfg.year }/tileset.json`;

const sources = cfg.urls.length > 0
	? cfg.urls.map( ( url, i ) => ( { name: `URL${ i + 1 }`, url } ) )
	: cfg.wards.map( code => ( { name: WARD_NAMES[ code ] ?? code, url: specUrl( code ) } ) );

// ---------------------------------------------------------------------------
// レンダラー・シーン・カメラ
// ---------------------------------------------------------------------------
const MB = 1024 * 1024;
const BG = 0xdfe6ee;
const UP = new THREE.Vector3( 0, 1, 0 );

const canvas = document.getElementById( 'view' );
const hudEl = document.getElementById( 'hud' );
const barEl = document.getElementById( 'bar' );

const renderer = new THREE.WebGLRenderer( { canvas, antialias: cfg.antialias, powerPreference: 'high-performance' } );
renderer.setPixelRatio( Math.min( window.devicePixelRatio, cfg.pixelRatio ) );
renderer.setSize( window.innerWidth, window.innerHeight );
renderer.setClearColor( BG );

const scene = new THREE.Scene();
scene.fog = new THREE.Fog( BG, 5000, 18000 ); // 遠景タイルの切り替わりを目立たなくする
scene.add( new THREE.HemisphereLight( 0xffffff, 0x8a9099, 1.4 ) );
const sun = new THREE.DirectionalLight( 0xffffff, 1.6 ); // 影は使わない（シャドウマップは重い）
sun.position.set( - 0.6, 1, 0.4 );
scene.add( sun );

const VIEW_OFFSET = new THREE.Vector3( 0, 700, 1100 ); // 注視点から見たカメラの初期位置
const camera = new THREE.PerspectiveCamera( 50, window.innerWidth / window.innerHeight, 2, 40000 );
camera.position.copy( VIEW_OFFSET );

// 必要なときだけ描画する（静止中は GPU を使わない）
let needsRender = true;
const requestRender = () => {

	needsRender = true;

};

let userMoved = false;
const controls = new MapControls( camera, canvas );
controls.enableDamping = true;
controls.dampingFactor = 0.12;
controls.zoomToCursor = true;
controls.maxPolarAngle = Math.PI * 0.47; // 地面より下に回り込ませない
controls.minDistance = 30;
controls.maxDistance = 15000;
controls.addEventListener( 'change', requestRender );
controls.addEventListener( 'start', () => {

	userMoved = true;

} );

// ---------------------------------------------------------------------------
// 座標系: タイルは ECEF（地心直交座標）。全タイルセットを 1 つのグループに入れ、
// 原点の緯度経度における接平面（X=東, Y=上, Z=南）へ変換する行列をそのグループに持たせる。
// ---------------------------------------------------------------------------
const geo = new THREE.Group();
geo.matrixAutoUpdate = false;
scene.add( geo );

let originSet = false;
const Y_UP = new THREE.Matrix4().makeRotationX( - Math.PI / 2 ); // ENU(Z上) → three.js(Y上)

function setOrigin( lat, lon ) {

	WGS84_ELLIPSOID.getEastNorthUpFrame( lat, lon, 0, geo.matrix ); // ENU → ECEF
	geo.matrix.invert().premultiply( Y_UP ); // ECEF → ENU → Y-up
	geo.updateMatrixWorld( true ); // 次の tiles.update() が新しい変換で走査できるよう即時反映
	originSet = true;

}

// 緯度経度(rad)・楕円体高(m) → シーン座標
function toScene( lat, lon, height, target = new THREE.Vector3() ) {

	return WGS84_ELLIPSOID.getCartographicToPosition( lat, lon, height, target ).applyMatrix4( geo.matrix );

}

// ---------------------------------------------------------------------------
// タイルセット
// ---------------------------------------------------------------------------
// Draco / KTX2 のデコーダー（WASM）は、vite.config.js のプラグインが libs/ 以下に配る three.js 同梱のもの。
// タイルがこれらの圧縮を使っていなければ、実行時に取得されることはない
const LIBS = `${ import.meta.env.BASE_URL }libs/`;
const dracoLoader = new DRACOLoader().setDecoderPath( `${ LIBS }draco/` );
const ktx2Loader = new KTX2Loader().setTranscoderPath( `${ LIBS }basis/` ).detectSupport( renderer );

const state = { lodColors: false, lastError: '', notice: '' };
const lodVisible = [ 0, 0 ]; // 表示中タイルに含まれる建物数 [LOD1, LOD2]
const counted = new WeakSet();

// タイルキャッシュは全タイルセットで 1 つを共有する（ライブラリ既定のインスタンスを使う。
// 自作の LRUCache を渡すと UnloadTilesPlugin が例外を出すため、既定のものの上限だけ変える）。
// 上限はハードキャップで、溢れた分のタイルは読み込まれない（HUD の「拒否」が増える）。
// 溢れたときの対処は下の「詳細度の自動調整」が行う。
let lruCache = null;

for ( const src of sources ) {

	const tiles = new TilesRenderer( src.url );
	if ( lruCache === null ) {

		lruCache = tiles.lruCache;
		lruCache.maxBytesSize = cfg.cacheMB * MB;
		lruCache.minBytesSize = lruCache.maxBytesSize * 0.75;

	}

	tiles.lruCache = lruCache;
	tiles.errorTarget = cfg.errorTarget;
	tiles.registerPlugin( new GLTFExtensionsPlugin( { dracoLoader, ktxLoader: ktx2Loader, autoDispose: false } ) );
	tiles.registerPlugin( createPostProcessPlugin( tiles ) ); // マテリアル差し替えとテクスチャ解像度の調整
	tiles.registerPlugin( new UpdateOnChangePlugin() ); // カメラもタイルも変化がないフレームは走査を省略
	const unload = new UnloadTilesPlugin( { delay: cfg.unloadDelay } ); // 非表示タイルを GPU から解放
	tiles.registerPlugin( unload );
	tiles.setCamera( camera );
	tiles.setResolutionFromRenderer( camera, renderer );
	geo.add( tiles.group );

	Object.assign( src, { tiles, unload, lat: null, lon: null, radius: 0, groundH: null, ground: null } );

	tiles.addEventListener( 'load-root-tileset', () => onRootLoaded( src ) );
	tiles.addEventListener( 'load-tileset', e => onTilesetLoaded( src, e.tileset ) );
	tiles.addEventListener( 'load-model', e => onModelLoaded( e.scene, e.url ) );
	tiles.addEventListener( 'tile-visibility-change', e => onVisibilityChange( e.scene, e.visible ) );
	tiles.addEventListener( 'dispose-model', e => {

		onVisibilityChange( e.scene, false );
		if ( e.scene.userData.tex ) e.scene.userData.tex.disposed = true;

	} );
	tiles.addEventListener( 'load-error', e => {

		state.lastError = `${ src.name }: ${ e.error?.message ?? e.error } (${ e.url })`;

	} );

}

const _sphere = new THREE.Sphere();
const _box = new THREE.Box3();
const _boxMatrix = new THREE.Matrix4();
const _corner = new THREE.Vector3();
const _carto = { lat: 0, lon: 0, height: 0 };

function onRootLoaded( src ) {

	// ルートの境界ボリューム（ECEF）から、このタイルセットの中心緯度経度と半径を得る
	if ( ! src.tiles.getBoundingSphere( _sphere ) ) return;
	WGS84_ELLIPSOID.getPositionToCartographic( _sphere.center, _carto );
	src.lat = _carto.lat;
	src.lon = _carto.lon;
	src.radius = _sphere.radius;

	// region を持たないタイルセット（box / sphere）は、境界ボックスの最下点を地面の高さとみなす
	if ( src.groundH === null && src.tiles.getOrientedBoundingBox( _box, _boxMatrix ) ) {

		let min = Infinity;
		for ( let i = 0; i < 8; i ++ ) {

			_corner.set( i & 1 ? _box.max.x : _box.min.x, i & 2 ? _box.max.y : _box.min.y, i & 4 ? _box.max.z : _box.min.z );
			min = Math.min( min, WGS84_ELLIPSOID.getPositionToCartographic( _corner.applyMatrix4( _boxMatrix ), _carto ).height );

		}

		src.groundH = min;
		src.groundFromRoot = true;

	}

	// 最初に読めたタイルセットの中心を原点にする。以降のタイルセットは同じ座標系に並ぶ。
	// 読み込みの順序は通信しだいなので、先頭のタイルセットが後から届いた場合は（操作前なら）そちらを原点に取り直す
	if ( ! originSet || ( src === sources[ 0 ] && ! userMoved ) ) {

		setOrigin( src.lat, src.lon );
		focus( src );

	}

	sources.forEach( updateGround );
	requestRender();

}

function onTilesetLoaded( src, tileset ) {

	// 高さは楕円体高で入っている。region の最低高さを簡易地面の高さに使う。
	// 公式 API の複合 tileset.json はルートの高さがダミー値なので、参照先（外部タイルセット）の値を優先する
	const region = tileset?.root?.boundingVolume?.region;
	if ( ! region ) return;

	const isRoot = tileset === src.tiles.rootTileset;
	const provisional = src.groundH === null || src.groundFromRoot;
	if ( isRoot ) {

		src.groundH = region[ 4 ];
		src.groundFromRoot = true;

	} else {

		src.groundH = provisional ? region[ 4 ] : Math.min( src.groundH, region[ 4 ] );
		src.groundFromRoot = false;
		if ( provisional && ! userMoved && focused === src ) focus( src ); // 正しい地面高で注視点を取り直す

	}

	updateGround( src );

}

// 簡易地面: タイルセットごとの円盤。地形（起伏）は表現しないため、台地上の建物は浮いて見える
const groundMaterial = new THREE.MeshLambertMaterial( {
	color: 0xc9d1da, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1,
} );
const groundGeometry = new THREE.CircleGeometry( 1, 64 ).rotateX( - Math.PI / 2 );
const _normal = new THREE.Vector3();

function updateGround( src ) {

	if ( ! cfg.ground || ! originSet || src.lat === null || src.groundH === null ) return;
	if ( ! src.ground ) {

		src.ground = new THREE.Mesh( groundGeometry, groundMaterial );
		scene.add( src.ground );

	}

	toScene( src.lat, src.lon, src.groundH, src.ground.position );
	WGS84_ELLIPSOID.getCartographicToNormal( src.lat, src.lon, _normal ).transformDirection( geo.matrix );
	src.ground.quaternion.setFromUnitVectors( UP, _normal ); // その地点の鉛直に合わせる（地球の丸み分）
	src.ground.scale.setScalar( src.radius * 1.05 );
	requestRender();

}

let focused = null;
const _offset = new THREE.Vector3();

function focus( src ) {

	if ( ! originSet || src.lat === null ) return;
	focused = src;
	_offset.subVectors( camera.position, controls.target );
	toScene( src.lat, src.lon, src.groundH ?? 40, controls.target );
	camera.position.addVectors( controls.target, _offset );
	controls.update();
	requestRender();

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
	maxSeen: 0, shrinks: 0, upgrades: 0, failures: 0, pending: 0, resizing: 0, inWorker: 0,
	shownFull: 0, shownReduced: 0, nearest: null, // 表示中タイルの内訳（数値表示用）
};
const net = { bytes: 0, refetchBytes: 0 }; // 受信したタイルデータ量（展開後）と、高解像度化のために取り直した量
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
	return Math.sqrt( lruCache.maxBytesSize * TEX_CAP_SHARE / ( 4 * 4 / 3 ) ); // RGBA + ミップマップ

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
		const source = sources ? sources[ i ] : textures[ 0 ].image;
		let next = source;
		if ( source.width !== width || source.height !== height ) {

			// 元の画像（source）はここで使えなくなる。縮小できず画像が失われた場合は 1×1 の画像で代用する
			next = await resizeImage( source, width, height ).catch( () => null ) ?? getBlankImage();

		}

		if ( info.disposed ) { // 待っている間にタイルが破棄された

			if ( next !== source ) next.close?.();
			return;

		}

		const old = textures[ 0 ].image;
		if ( next === old ) return;

		// 寸法が変わるので GPU 側のテクスチャを作り直させる（確保済みの領域へ別寸法の画像は書き込めない）。
		// 同じ画像を共有する Texture は、同じフレーム内でまとめて破棄・差し替えする
		for ( const texture of textures ) texture.dispose();
		textures[ 0 ].image = next; // 画像は Source が持つので、共有している全 Texture に反映される
		for ( const texture of textures ) texture.needsUpdate = true;
		if ( next === source ) adopted.add( source );
		old?.close?.();

	} ) );

	if ( ! info.disposed ) {

		info.factor = factor;
		if ( tile.engineData.scene === model ) src.tiles.recalculateBytesUsed( tile ); // キャッシュの計上を更新
		requestRender();

	}

	return adopted;

}

// 解像度を上げる: タイルを取り直して元のテクスチャを得る（ブラウザの HTTP キャッシュが効けば再ダウンロードは起きない）
async function upgradeTextures( src, tile, model, factor ) {

	const info = model.userData.tex;
	info.busy = true;
	texStats.pending ++;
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

	// 解像度を上げるのは予算に余裕があるときだけ（上げた分はキャッシュ上限を超えて計上されうるため）。
	// 空きがなくて上げられない状態が続くときは、自動調整が全体の係数を下げて遠くのタイルから空ける
	const blocked = auto.usedBytes > 0.85 * lruCache.maxBytesSize;
	auto.starved = blocked && ! auto.squeeze && upgrades.length > 0 ? auto.starved + 1 : 0;
	if ( auto.squeeze || blocked ) return;
	upgrades.sort( ( a, b ) => a.distance - b.distance ); // 近いタイルから
	for ( const u of upgrades ) {

		if ( texStats.pending >= TEX_MAX_UPGRADES ) break;
		upgradeTextures( u.src, u.tile, u.model, u.wanted );

	}

}

// タイル読み込み直後の後処理（ライブラリがメモリ使用量を計上する前に走る）
function createPostProcessPlugin( tiles ) {

	return {
		name: 'PLATEAU_POSTPROCESS',

		// 受信量を数えるだけ。何も返さないので、解析そのものはライブラリ既定の処理が行う
		parseTile( content ) {

			if ( content?.byteLength ) net.bytes += content.byteLength;

		},

		async processTileModel( model, tile ) {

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
				texelSize: measureTexelSize( model, groups ), // 元の細かさ(m/テクセル)
			};
			for ( const [ w, h ] of sizes ) texStats.maxSeen = Math.max( texStats.maxSeen, w, h );

			// いまの視点で使われていないタイルと、すぐ子タイルに置き換えられるタイルは代替表示用の解像度にする
			const t = tile.traversal;
			const fallback = ! t?.used || isPlaceholder( tile, tiles.errorTarget );
			const factor = wantedTextureFactor( info, tile, fallback );
			if ( factor < 1 ) {

				texStats.shrinks ++;
				await setTextureFactor( { tiles }, tile, model, factor );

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
const bench = { active: false, start: 0, duration: cfg.benchSeconds * 1000, dts: [], cpu: [], result: '' };

function startBenchmark() {

	if ( bench.active || ! originSet ) return;
	Object.assign( bench, { active: true, start: performance.now(), dts: [], cpu: [], result: '' } );
	controls.enabled = false;

}

function stepBenchmark( now, dt ) {

	if ( now - bench.start >= bench.duration ) {

		const dts = bench.dts.slice( 1 ).sort( ( a, b ) => b - a ); // 先頭フレームは除く
		const mean = a => a.reduce( ( s, v ) => s + v, 0 ) / Math.max( a.length, 1 );
		const worst = dts.slice( 0, Math.max( 1, Math.round( dts.length * 0.01 ) ) );
		bench.result = `計測 ${ cfg.benchSeconds }s: 平均 ${ ( 1000 / mean( dts ) ).toFixed( 1 ) }fps / 1%low ${ ( 1000 / mean( worst ) ).toFixed( 1 ) }fps`
			+ ` / 最大 ${ dts[ 0 ].toFixed( 0 ) }ms / JS ${ mean( bench.cpu ).toFixed( 1 ) }ms`;
		console.log( bench.result );
		bench.active = false;
		controls.enabled = true;
		controls.update();
		return;

	}

	bench.dts.push( dt );
	_offset.subVectors( camera.position, controls.target ).applyAxisAngle( UP, ( 2 * Math.PI * dt ) / bench.duration );
	camera.position.addVectors( controls.target, _offset );
	camera.lookAt( controls.target );

}

// ---------------------------------------------------------------------------
// HUD
// ---------------------------------------------------------------------------
function addButton( label, onClick, isOn ) {

	const button = document.createElement( 'button' );
	button.textContent = label;
	button.addEventListener( 'click', () => {

		onClick();
		if ( isOn ) button.classList.toggle( 'on', isOn() );

	} );
	if ( isOn ) button.classList.toggle( 'on', isOn() );
	barEl.appendChild( button );

}

for ( const src of sources ) addButton( src.name, () => focus( src ) );
if ( cfg.urls.length === 0 ) {

	addButton( `テクスチャ: ${ cfg.texture ? 'ON' : 'OFF' }`, () => {

		q.set( 'tex', cfg.texture ? '0' : '1' );
		location.search = q.toString(); // 別のタイルセットになるため読み込み直す

	} );

}

addButton( 'LOD色分け', toggleLodColors, () => state.lodColors );
addButton( `計測(${ cfg.benchSeconds }秒)`, startBenchmark );
addButton( '数値', () => {

	hudEl.hidden = ! hudEl.hidden; // 画面の狭い端末用に数値表示を畳む

}, () => ! hudEl.hidden );

const frameTimes = [];
const info = { calls: 0, triangles: 0, js: 0 };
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

	const budget = lruCache.maxBytesSize;
	if ( auto.squeeze || texStats.resizing > 0 ) return; // 縮小の結果が出るまでは次の判断をしない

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

		} else {

			setErrorScale( auto.errScale * step, now );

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
		`メモリ 表示分${ fmt( shownBytes / MB ) } / 使用中${ fmt( auto.usedBytes / MB ) }(うちテクスチャ${ fmt( auto.texBytes / MB ) }) / cache${ fmt( lruCache.cachedBytes / MB ) } / 予算${ fmt( lruCache.maxBytesSize / MB ) }MB${ lruCache.isFull() ? ' 満杯' : '' }`,
		`建物(表示中) LOD2 ${ fmt( lodVisible[ 1 ] ) } / LOD1 ${ fmt( lodVisible[ 0 ] ) }  geo ${ fmt( mem.geometries ) } tex ${ fmt( mem.textures ) }`,
		`テクスチャ 表示中: 原寸${ fmt( texStats.shownFull ) } / 縮小${ fmt( texStats.shownReduced ) }${ nearestText() }`,
		`テクスチャ処理 元の最大${ texStats.maxSeen }px  縮小${ fmt( texStats.shrinks ) }回  高解像度化${ fmt( texStats.upgrades ) }回`
			+ ( texStats.pending || texStats.failures ? `(処理中${ texStats.pending } 失敗${ texStats.failures })` : '' )
			+ ( auto.texScale < 1 ? `  解像度×${ auto.texScale.toFixed( 2 ) }(自動)` : '' ),
		`err ${ err }  dpr ${ renderer.getPixelRatio() }  mat ${ cfg.lambert ? 'lambert' : 'standard' }`,
	];
	if ( bench.active ) lines.push( `計測中… ${ ( ( now - bench.start ) / 1000 ).toFixed( 1 ) }/${ cfg.benchSeconds }s` );
	if ( bench.result ) lines.push( bench.result );
	if ( state.lastError ) lines.push( `読込エラー: ${ state.lastError }` );
	if ( state.notice ) lines.push( state.notice );
	hudEl.textContent = lines.join( '\n' );

}

// ---------------------------------------------------------------------------
// ループ
// ---------------------------------------------------------------------------
let last = performance.now();
let tickAt = 0;

function frame( now ) {

	requestAnimationFrame( frame );
	const dt = now - last;
	last = now;

	if ( bench.active ) stepBenchmark( now, dt ); else controls.update();

	// タイルの取捨選択。UpdateOnChangePlugin により、変化がなければ内部で即リターンする
	camera.updateMatrixWorld();
	const t0 = performance.now();
	for ( const src of sources ) src.tiles.update();

	if ( needsRender || bench.active ) {

		needsRender = false;
		renderer.render( scene, camera );
		info.js = performance.now() - t0;
		info.calls = renderer.info.render.calls;
		info.triangles = renderer.info.render.triangles;
		frameTimes.push( now );
		if ( bench.active ) bench.cpu.push( info.js );

	}

	if ( now - tickAt > 500 ) {

		tickAt = now;
		adaptDetail( now );
		manageTextures( now );
		updateHud( now );

	}

}

// GPU メモリが足りなくなると、ブラウザが WebGL コンテキストを破棄することがある（画面が真っ白になる）
canvas.addEventListener( 'webglcontextlost', () => {

	state.notice = 'WebGL コンテキストが失われました（GPU メモリ不足の可能性）。cache を下げて読み込み直してください';

} );

window.addEventListener( 'resize', () => {

	camera.aspect = window.innerWidth / window.innerHeight;
	camera.updateProjectionMatrix();
	renderer.setSize( window.innerWidth, window.innerHeight );
	for ( const src of sources ) src.tiles.setResolutionFromRenderer( camera, renderer );
	requestRender();

} );

// コンソールからの調整・確認用
window.viewer = { cfg, sources, scene, camera, controls, renderer, lruCache, auto, texStats, net, dracoLoader, ktx2Loader, focus, toggleLodColors, startBenchmark, estimateBytes: MemoryUtils.estimateBytesUsed };

requestAnimationFrame( frame );
