import "./Avatar.css";

export type AvatarSize = "sm" | "md" | "lg";

export interface AvatarProps {
  name: string;
  src?: string;
  size?: AvatarSize;
}

function initials(name: string) {
  return name.trim().split(/\s+/).slice(0, 2).map((w) => w[0]?.toUpperCase()).join("") || "?";
}

export function Avatar({ name, src, size = "md" }: AvatarProps) {
  return (
    <span className={`ds-avatar ds-avatar--${size}`} role="img" aria-label={name} title={name}>
      {src ? <img src={src} alt="" className="ds-avatar__img" /> : initials(name)}
    </span>
  );
}
