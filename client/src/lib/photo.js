/** Makes a photo smaller on the phone. "source" is a file or a data: link. */
export async function shrinkPhoto(source, maxDimension = 1280, quality = 0.8) {
  const url = typeof source === 'string' ? source : URL.createObjectURL(source);
  try {
    const img = new Image();
    await new Promise((resolve, reject) => {
      img.onload = resolve;
      img.onerror = () => reject(new Error('This file cannot be opened as a photo'));
      img.src = url;
    });
    const scale = Math.min(1, maxDimension / Math.max(img.naturalWidth, img.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(img.naturalWidth * scale);
    canvas.height = Math.round(img.naturalHeight * scale);
    canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
    const small = canvas.toDataURL('image/jpeg', quality);
    // A phone that runs out of memory gives back an empty picture instead of an error
    if (!small.startsWith('data:image/jpeg') || small.length < 100) throw new Error('This photo could not be made smaller');
    return small;
  } finally {
    if (url !== source) URL.revokeObjectURL(url);
  }
}
