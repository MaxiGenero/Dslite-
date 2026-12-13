# ds/ — Design System vendorizado

Copia de `../../design-system/src` (`tokens/`, `styles/`, `components/`),
incluida adentro de este proyecto para que `discord-lite` sea desplegable
por sí solo (Docker/hosting) sin depender de carpetas hermanas.

**No editar acá:** los cambios se hacen en `../design-system` y después se
re-copia:

```bash
cp -R ../../design-system/src/tokens ../../design-system/src/styles \
      ../../design-system/src/components ./ds/
```

La alias `@ds` (en `vite.config.ts` y `tsconfig.json`) apunta a esta carpeta.
