<template>
  <span class="deleted-tag" title="This session has been deleted">deleted</span>
</template>

<style scoped>
.deleted-tag {
  display: inline-block;
  margin-left: 6px;
  padding: 0 5px;
  font-size: 10px;
  font-weight: 500;
  line-height: 1.5;
  border: 1px solid var(--bs-border-color);
  border-radius: 4px;
  color: var(--bs-secondary-color);
  background: var(--bs-tertiary-bg);
  vertical-align: middle;
  white-space: nowrap;
}
</style>
