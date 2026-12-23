package dev.taskdesk.mobile.ui

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.ImageDecoder
import android.media.ExifInterface
import java.io.InputStream

/**
 * A picture the way its camera held it, or null when it is no image. Phones save an upright photo turned, with its
 * turn in the file (EXIF). `BitmapFactory` ignores that, so a turned photo goes through `ImageDecoder`, which applies
 * it; every other picture is read as before. `sample` gets the picture's width and height and says by how much to make
 * it smaller (1 = as it is). Reads the file: call it off the main thread.
 */
internal fun uprightPicture(source: ImageDecoder.Source, open: () -> InputStream?, sample: (width: Int, height: Int) -> Int): Bitmap? {
    val turn = runCatching { open()?.use { ExifInterface(it).getAttributeInt(ExifInterface.TAG_ORIENTATION, 0) } }.getOrNull() ?: 0
    if (turn > ExifInterface.ORIENTATION_NORMAL) return runCatching {
        ImageDecoder.decodeBitmap(source) { decoder, info, _ ->
            decoder.allocator = ImageDecoder.ALLOCATOR_SOFTWARE // its pixels are read again (the profile picture's crop)
            decoder.setTargetSampleSize(sample(info.size.width, info.size.height))
            decoder.setOnPartialImageListener { true } // a file that ends early shows what is there
        }
    }.getOrNull()
    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    open()?.use { BitmapFactory.decodeStream(it, null, bounds) }
    if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null
    val options = BitmapFactory.Options().apply { inSampleSize = sample(bounds.outWidth, bounds.outHeight) }
    return open()?.use { BitmapFactory.decodeStream(it, null, options) }
}
