// テクスチャ画像の縮小をメインスレッドの外で行うワーカー。
// 画像（ImageBitmap）は転送で受け渡すので、コピーは発生しない。
// 失敗したときは元の画像をそのまま返す（呼び出し側がメインスレッドで処理し直す）。
self.onmessage = async ( { data: { id, image, width, height } } ) => {

	try {

		// GLTFLoader が ImageBitmap を作るときと同じ設定（アルファ・色空間）を引き継ぐ
		const resized = await createImageBitmap( image, {
			resizeWidth: width, resizeHeight: height, resizeQuality: 'high',
			premultiplyAlpha: 'none', colorSpaceConversion: 'none',
		} );
		if ( resized.width !== width || resized.height !== height ) {

			resized.close();
			throw new Error( 'resize options are not supported' );

		}

		image.close();
		self.postMessage( { id, image: resized }, [ resized ] );

	} catch ( error ) {

		self.postMessage( { id, image, error: String( error ) }, [ image ] );

	}

};

self.postMessage( { ready: true } );
