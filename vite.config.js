import { defineConfig } from 'vite';
import { createReadStream, readdirSync, readFileSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// three.js 同梱の Draco / Basis(KTX2) デコーダーを、固定パス libs/draco/・libs/basis/ で配る。
// three.js 既定の解決方法（import.meta.url 基準）は、開発サーバーが依存を事前バンドルすると
// パスがずれて壊れるため、開発時もビルド後も同じ固定パスから読ませる。
const ROOT = fileURLToPath( new URL( '.', import.meta.url ) );
const DECODERS = {
	'libs/draco/': 'node_modules/three/examples/jsm/libs/draco/gltf',
	'libs/basis/': 'node_modules/three/examples/jsm/libs/basis',
};
const MIME = { '.wasm': 'application/wasm', '.js': 'text/javascript' };

function threeDecoders() {

	const files = new Map(); // 'libs/draco/draco_decoder.wasm' → 実ファイルの絶対パス
	for ( const [ prefix, dir ] of Object.entries( DECODERS ) ) {

		for ( const name of readdirSync( resolve( ROOT, dir ) ) ) {

			if ( MIME[ extname( name ) ] ) files.set( prefix + name, join( ROOT, dir, name ) );

		}

	}

	return {
		name: 'three-decoders',

		// 開発サーバー: node_modules から直接返す
		configureServer( server ) {

			server.middlewares.use( ( req, res, next ) => {

				const file = files.get( ( req.url ?? '' ).split( '?' )[ 0 ].replace( /^\/+/, '' ) );
				if ( ! file ) return next();
				res.setHeader( 'Content-Type', MIME[ extname( file ) ] );
				createReadStream( file ).pipe( res );

			} );

		},

		// ビルド: dist/libs/ に同じ名前で出力する
		generateBundle() {

			for ( const [ fileName, file ] of files ) {

				this.emitFile( { type: 'asset', fileName, source: readFileSync( file ) } );

			}

		},
	};

}

export default defineConfig( {
	base: './', // ビルド成果物（dist/）をサブパスにもそのまま置けるようにする
	plugins: [ threeDecoders() ],
	build: {
		target: 'es2022',
		chunkSizeWarningLimit: 1000, // three.js 本体を含むため 1 チャンク約 0.8MB（gzip 約 0.2MB）
	},
} );
