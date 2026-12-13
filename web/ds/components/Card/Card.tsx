import type { HTMLAttributes, ReactNode } from "react";
import "./Card.css";

export interface CardProps extends HTMLAttributes<HTMLDivElement> {
  title?: string;
  subtitle?: string;
  footer?: ReactNode;
  padded?: boolean;
  children: ReactNode;
}

export function Card({ title, subtitle, footer, padded = true, className = "", children, ...props }: CardProps) {
  return (
    <section className={`ds-card ${className}`.trim()} {...props}>
      {(title || subtitle) && (
        <header className="ds-card__header">
          {title && <h3 className="ds-card__title">{title}</h3>}
          {subtitle && <p className="ds-card__subtitle">{subtitle}</p>}
        </header>
      )}
      <div className={padded ? "ds-card__body" : undefined}>{children}</div>
      {footer && <footer className="ds-card__footer">{footer}</footer>}
    </section>
  );
}
