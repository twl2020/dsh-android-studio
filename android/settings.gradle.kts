pluginManagement {
    repositories {
        providers.gradleProperty("assistantOfflineRepo").orNull?.let { maven { url = uri(it) } }
        if (providers.gradleProperty("assistantOfflineRepo").isPresent) {
            flatDir {
                dirs(gradle.gradleHomeDir!!.resolve("lib"))
                content {
                    includeVersion("org.jetbrains.kotlin", "kotlin-stdlib", "2.0.20")
                    includeVersion("org.jetbrains.kotlin", "kotlin-reflect", "2.0.20")
                }
            }
        }
        google(); mavenCentral(); gradlePluginPortal()
    }
}
dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        providers.gradleProperty("assistantOfflineRepo").orNull?.let { maven { url = uri(it) } }
        google(); mavenCentral()
    }
}
rootProject.name = "dsh-android-assistant"
include(":app")
