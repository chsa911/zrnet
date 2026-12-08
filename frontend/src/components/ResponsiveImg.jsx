// frontend/src/components/ResponsiveImg.jsx
// <img> for photos that also exist as .avif and .webp next to the .jpeg
// (public/assets/images/...). Browsers pick the smallest format they support;
// the .jpeg stays as fallback.
import React from "react";

export default function ResponsiveImg({ src, alt = "", lazy = false, ...rest }) {
  const base = String(src || "").replace(/\.(jpe?g|png)$/i, "");
  const hasVariants = base !== src;
  const img = (
    <img
      src={src}
      alt={alt}
      decoding="async"
      loading={lazy ? "lazy" : undefined}
      {...rest}
    />
  );
  if (!hasVariants) return img;
  return (
    <picture>
      <source type="image/avif" srcSet={`${base}.avif`} />
      <source type="image/webp" srcSet={`${base}.webp`} />
      {img}
    </picture>
  );
}
