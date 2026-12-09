# Revisar cambios de dos agentes

En el detalle de una rama, abre **Revisión de agentes**, elige otro worktree del mismo repo y pulsa **Comparar**. Ramify toma una foto local respecto a la base del repo. Incluye cambios confirmados, pendientes y archivos nuevos no ignorados. Los renombres cuentan tanto por la ruta anterior como por la nueva. Si una rama heredó un cambio de la otra, también puede aparecer respecto a la base. La lista señala rutas que revisar, no conflictos de Git.

En Escritorio y VS Code/Cursor, **Consultar GitHub Actions** muestra las últimas ejecuciones que GitHub atribuye al commit local exacto de cada rama. Necesita `gh` ya autenticado y un remoto GitHub en `origin`. No presume que una ejecución haya pasado si falta, ni cubre cambios sin commit. Si el host no puede consultar CI, los solapamientos locales siguen disponibles. No consulta otros proveedores ni inicia workflows.

Para comprobar un cambio hecho después de abrir la vista, pulsa **Actualizar comparación**. La vista no hace merge ni cambia el estado de Git.


## Antes de cerrar una rama

Pulsa **¿Puedo cerrar esta rama?** para ver una foto de solo lectura, aunque sea el único worktree. Ramify indica si hay cambios sin commit, qué commits no están en el historial de la base local, solapamientos con el worktree elegido si lo pudo comparar y actividad de agentes detectada. Una rama con cambios o con historial sin verificar no cuenta como despejada.

En escritorio y VS Code/Cursor, **Consultar CI de este commit** lee GitHub Actions bajo demanda para el SHA exacto de la foto, sin iniciar ejecuciones. El panel del navegador no tiene acceso a la CI. Que no haya ejecuciones no significa que la CI haya pasado y la CI no cubre los cambios locales.

Actualiza la revisión si se mueve alguna rama. La base local puede ir por detrás de GitHub y un squash puede conservar el contenido sin los commits originales. El solapamiento es orientativo, no se comprueban los archivos ignorados y la revisión nunca cierra, borra ni fusiona un worktree.
