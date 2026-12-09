# Revisar cambios de dos agentes

En el detalle de una rama, abre **Revisión de agentes**, elige otro worktree del mismo repo y pulsa **Comparar**. Ramify toma una foto local respecto a la base del repo. Incluye cambios confirmados, pendientes y archivos nuevos no ignorados. Los renombres cuentan tanto por la ruta anterior como por la nueva. Si una rama heredó un cambio de la otra, también puede aparecer respecto a la base. La lista señala rutas que revisar, no conflictos de Git.

En Escritorio y VS Code/Cursor, **Consultar GitHub Actions** muestra las últimas ejecuciones que GitHub atribuye al commit local exacto de cada rama. Necesita `gh` ya autenticado y un remoto GitHub en `origin`. No presume que una ejecución haya pasado si falta, ni cubre cambios sin commit. Si el host no puede consultar CI, los solapamientos locales siguen disponibles. No consulta otros proveedores ni inicia workflows.

Para comprobar un cambio hecho después de abrir la vista, pulsa **Actualizar comparación**. La vista no hace merge ni cambia el estado de Git.
