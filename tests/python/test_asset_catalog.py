"""Template icon merges: catalog content rules and the BOM tree layout CoreUI reads.

Two on-device regressions are covered here:
- The tree writer left out the inline key copies of RENDITIONS nodes and the last child
  of index nodes, so iOS could not resolve any merged rendition.
- Even a correctly written catalog that held only the icon's renditions rendered flat;
  the layered icon appeared only when the template's complete catalog came along. Merges
  therefore build on the template's catalog and add the app's own assets.
These checks are archive-level; the behaviour on device was established separately.
"""

from __future__ import annotations

import unittest

import car_fixtures as cf

from ios_cloak.asset_catalog import _Catalog, copy_catalog_icon


def rendition_names(data: bytes, identifier: int) -> set[str]:
    catalog = _Catalog(data)
    return {bytes(r.data[40:168]).split(b"\0")[0].decode() for r in catalog.renditions if r.id == identifier}


def facet_names(data: bytes) -> set[str]:
    return {key.decode() for key in _Catalog(data).facets}


class TemplateCatalogMergeTests(unittest.TestCase):
    def test_merge_keeps_the_whole_template_catalog_and_every_app_asset(self) -> None:
        template = cf.build_catalog("template", 3, prefix="Template", id_base=3000)
        app = cf.build_catalog("app", 5)
        merged = copy_catalog_icon(template, app, "AppIcon", "AppIcon").data
        self.assertEqual(facet_names(merged), facet_names(template) | facet_names(app))
        self.assertEqual(rendition_names(merged, cf.ICON_ID), {"template-0.png", "template-1.png"})
        self.assertEqual(rendition_names(merged, 3001), {"template-template-1.png"})
        self.assertEqual(rendition_names(merged, 104), {"app-image-4.png"})

    def test_app_assets_win_name_and_packed_atlas_clashes(self) -> None:
        template = cf.build_catalog("template", 3, atlas="template")
        app = cf.build_catalog("app", 2, atlas="app")
        merged = copy_catalog_icon(template, app, "AppIcon", "AppIcon").data
        self.assertEqual(rendition_names(merged, 100), {"app-image-0.png"})
        self.assertEqual(rendition_names(merged, 0), {"ZZZZPackedAsset-app"})
        self.assertEqual(rendition_names(merged, cf.ICON_ID), {"template-0.png", "template-1.png"})
        self.assertEqual(rendition_names(merged, 102), {"template-image-2.png"})  # template-only asset kept

    def test_app_icon_with_another_identifier_is_replaced(self) -> None:
        template = cf.build_catalog("template")
        app = cf.build_catalog("app", icon_id=4242)
        merged = copy_catalog_icon(template, app, "AppIcon", "AppIcon").data
        self.assertEqual(rendition_names(merged, cf.ICON_ID), {"template-0.png", "template-1.png"})
        self.assertEqual(rendition_names(merged, 4242), set())

    def test_app_asset_may_not_displace_the_template_icon(self) -> None:
        template = cf.build_catalog("template")
        app = cf.build_catalog("app", 1, id_base=cf.ICON_ID, icon_id=4242)  # Image-0000 takes the icon's identifier
        with self.assertRaises(ValueError):
            copy_catalog_icon(template, app, "AppIcon", "AppIcon")

    def test_portable_form_is_the_template_catalog_unchanged(self) -> None:
        template = cf.build_catalog("template", 3, atlas="template")
        self.assertEqual(copy_catalog_icon(template, None, "AppIcon", "").data, template)


class MergedCatalogLayoutTests(unittest.TestCase):
    def test_merged_catalog_matches_actool_tree_layout(self) -> None:
        merged = copy_catalog_icon(cf.build_catalog("template"), cf.build_catalog("app", 5), "AppIcon", "AppIcon").data
        self.assertEqual(cf.check_trees(merged)["RENDITIONS"], 0)

    def test_large_app_writes_index_nodes_with_last_child(self) -> None:
        merged = copy_catalog_icon(cf.build_catalog("template"), cf.build_catalog("app", 700), "AppIcon", "AppIcon").data
        depths = cf.check_trees(merged)
        self.assertEqual(depths["RENDITIONS"], 1)
        self.assertEqual(depths["BITMAPKEYS"], 1)
        self.assertEqual(len(_Catalog(merged).renditions), 702)

    def test_deep_trees_nest_index_nodes(self) -> None:
        # BITMAPKEYS nodes hold at most 126 entries, so 16,200 rows need two index levels.
        merged = copy_catalog_icon(cf.build_catalog("template"), cf.build_catalog("app", 16_200), "AppIcon", "AppIcon").data
        self.assertEqual(cf.check_trees(merged)["BITMAPKEYS"], 2)


if __name__ == "__main__":
    unittest.main()
