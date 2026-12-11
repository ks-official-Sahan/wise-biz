import type { ProductImage as Image } from "@sf/lib/types.ts";

/**
 * The media pipeline already serves 128/512/1024 renditions, so a plain <img> with srcset is enough; next/image would
 * re-encode them through an optimizer the storefront does not run.
 */
export function ProductImage({
  image,
  sizes,
  priority = false,
}: {
  readonly image: Image;
  readonly sizes: string;
  readonly priority?: boolean;
}) {
  return (
    // eslint-disable-next-line @next/next/no-img-element -- renditions are pre-sized by the media pipeline
    <img
      src={image.src[512]}
      srcSet={`${image.src[512]} 512w, ${image.src[1024]} 1024w`}
      sizes={sizes}
      alt={image.alt}
      width={512}
      height={512}
      loading={priority ? "eager" : "lazy"}
      decoding="async"
      fetchPriority={priority ? "high" : "auto"}
    />
  );
}
