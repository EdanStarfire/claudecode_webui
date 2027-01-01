/**
 * Agent addresses (issue #2745): `project/agent`. Mirrors the Backend (slug_utils.slugify_name and
 * ReachService.project_slug): the prefix is the slug of the project name, the project id when two
 * projects share a slug. Only agents of other projects are shown by address.
 */

export function slugifyName(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/_/g, '-')
    .replace(/ /g, '-')
    .replace(/[^a-z0-9-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
}

export function projectPrefix(project, projects) {
  if (!project) return ''
  const slug = slugifyName(project.name) || project.project_id
  const clash = [...projects].some((p) => p.project_id !== project.project_id && slugifyName(p.name) === slug)
  return clash ? project.project_id : slug
}

/** `project/agent` of a session; `projects` is an array of project objects. */
export function agentAddress(session, projects) {
  const project = projects.find((p) => p.project_id === session.project_id)
  return `${projectPrefix(project, projects)}/${session.slug || slugifyName(session.name)}`
}
