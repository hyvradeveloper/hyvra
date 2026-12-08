// 📖 Docs: obsidian/frontend/components/common.md → "Gutter UI"

import Image from "next/image";

import { STACKED_TABLET, UP_TO } from "@/lib/breakpoints";

export type Frame = 390 | 768 | 1024 | 1440;

/**
 * A photo exported from Figma per frame (crop + colour as designed):
 * `/assets/<path>/<frame>/<name>.webp` with a `.jpg` fallback. `frames` lists
 * the frames that have one; a range without its own uses the next larger.
 */
export interface ArtPhoto {
  dir: string;
  name: string;
  frames: Frame[];
}

const MEDIA: Record<Exclude<Frame, 1440>, string> = { 390: UP_TO.base, 768: UP_TO.md, 1024: UP_TO.lg };

const artSources = ({ dir, name, frames }: ArtPhoto) => {
  const has = [...frames].sort((a, b) => a - b);
  const pick = (f: Frame) => has.find((x) => x >= f) ?? has[has.length - 1];
  const url = (f: Frame, ext: string) => `${dir}/${pick(f)}/${name}.${ext}`;
  return { url, ranges: ([390, 768, 1024] as const).map((f) => ({ media: MEDIA[f], f })) };
};

/**
 * <picture> for an `ArtPhoto`, cover-filling its box. `stackedTablet`: the
 * block takes the 768 arrangement on a portrait 1024 (`STACKED_TABLET`), so it
 * wears the 768 crop there too.
 */
export const ArtImage = ({
  art,
  alt,
  className = "",
  priority = false,
  stackedTablet = false,
}: {
  art: ArtPhoto;
  alt: string;
  className?: string;
  priority?: boolean;
  stackedTablet?: boolean;
}) => {
  const { url, ranges } = artSources(art);
  return (
    <picture>
      {stackedTablet && <source media={STACKED_TABLET} type="image/webp" srcSet={url(768, "webp")} />}
      {stackedTablet && <source media={STACKED_TABLET} srcSet={url(768, "jpg")} />}
      {ranges.map(({ media, f }) => (
        <source key={`w${f}`} media={media} type="image/webp" srcSet={url(f, "webp")} />
      ))}
      <source type="image/webp" srcSet={url(1440, "webp")} />
      {ranges.map(({ media, f }) => (
        <source key={`j${f}`} media={media} srcSet={url(f, "jpg")} />
      ))}
      { }
      <img
        src={url(1440, "jpg")}
        alt={alt}
        loading={priority ? "eager" : "lazy"}
        // The LCP photo jumps the queue ahead of the fonts and scripts
        // (it was fetched at Medium; optimization-history).
        fetchPriority={priority ? "high" : undefined}
        decoding="async"
        className={`absolute inset-0 size-full object-cover ${className}`}
      />
    </picture>
  );
};

/**
 * Photo (UI kit 9599:7868). Until Diana drops the real photo in: the Surface
 * ground with the placeholder mark centred (multiply). With `src` it is the
 * photo, cover-cropped. The box sets the size; the mark is `icon` px square
 * (or `iconClassName` sizes per range).
 */
export const Photo = ({
  src,
  art,
  alt = "",
  icon = 96,
  sizes,
  priority = false,
  className = "",
  imgClassName = "",
  iconClassName,
}: {
  src?: string;
  /** Per-frame Figma export (wins over `src`). */
  art?: ArtPhoto;
  alt?: string;
  icon?: number;
  sizes?: string;
  priority?: boolean;
  className?: string;
  imgClassName?: string;
  /** Size classes for the mark per range (overrides `icon`). */
  iconClassName?: string;
}) => (
  <div className={`relative overflow-hidden bg-surface ${className}`}>
    {art ? (
      <ArtImage art={art} alt={alt} className={imgClassName} priority={priority} />
    ) : src ? (
      <Image src={src} alt={alt} fill sizes={sizes} priority={priority} className={`object-cover ${imgClassName}`} />
    ) : (
      <span
        role={alt ? "img" : undefined}
        aria-label={alt || undefined}
        aria-hidden={alt ? undefined : true}
        className="absolute inset-0 flex items-center justify-center"
      >
        {/* eslint-disable-next-line @next/next/no-img-element -- a fixed 612 px mark */}
        <img
          src="/assets/ui/placeholder-photo.png"
          alt=""
          width={icon}
          height={icon}
          className={`shrink-0 mix-blend-multiply ${iconClassName ?? ""}`}
          style={iconClassName ? undefined : { width: `${icon / 16}rem`, height: `${icon / 16}rem` }}
        />
      </span>
    )}
  </div>
);
